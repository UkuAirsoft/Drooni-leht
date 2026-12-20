/* Pildid (droonid, printerid, AMS-id). Hoitakse lao andmetest eraldi, sest ladu on pilves üks dokument
   ja selle suurus on piiratud. Lao andmetesse läheb ainult pildi id.
   Pilt tehakse väiksemaks ja salvestatakse selle seadme IndexedDB-sse, sisse logides ka pilve (sync.js).
   Kasutamine: const id = await images.add(file); HTML-is <img data-img="${id}"> – src pannakse ise. */
(() => {
  const MAX_SIDE = 1000;
  const QUALITY = 0.8;
  const PENDING_KEY = 'kodu-ladu-pildid-ootel'; // pildid, mis lisati sisse logimata ja pole veel pilves

  const DB_NAME = 'kodu-ladu-pildid';
  let dbPromise = null;
  const openDb = () => dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('pildid');
    req.onsuccess = () => {
      // teine vahekaart kustutab andmebaasi (väljalogimine): sulge, et see ei jääks ootama
      req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
  async function store(mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('pildid', mode);
      const req = fn(tx.objectStore('pildid'));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    });
  }
  const local = {
    get: (id) => store('readonly', (s) => s.get(id)),
    put: (id, data) => store('readwrite', (s) => s.put(data, id)),
    del: (id) => store('readwrite', (s) => s.delete(id)),
  };

  const pending = {
    list: () => { try { return JSON.parse(localStorage.getItem(PENDING_KEY)) || []; } catch { return []; } },
    set: (ids) => { try { localStorage.setItem(PENDING_KEY, JSON.stringify(ids)); } catch { /* pole hullu */ } },
  };

  // Telefoni foto on mitu MB – tee sellest kuni 1000px JPEG (u 100 kB)
  function shrink(file) {
    return new Promise((resolve, reject) => {
      const src = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.naturalWidth * k);
        canvas.height = Math.round(img.naturalHeight * k);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(src);
        resolve(canvas.toDataURL('image/jpeg', QUALITY));
      };
      img.onerror = () => { URL.revokeObjectURL(src); reject(new Error('Seda faili ei saa pildina avada')); };
      img.src = src;
    });
  }

  const cache = new Map(); // id → data URL (või null, kui pilti ei leitud)

  async function url(id) {
    if (!id) return null;
    if (cache.get(id)) return cache.get(id);
    let data = await local.get(id).catch(() => null);
    if (!data && window.cloudImages) {
      data = await window.cloudImages.get(id).catch(() => null);
      if (data) local.put(id, data).catch(() => {});
    }
    cache.set(id, data || null);
    return data || null;
  }

  async function upload(id, data) {
    if (!window.cloudImages) return false;
    try {
      await window.cloudImages.put(id, data);
      return true;
    } catch (e) {
      console.warn('Pilt jäi ainult sellesse seadmesse:', e);
      return false;
    }
  }

  async function add(file) {
    const data = await shrink(file);
    const id = 'img_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    await local.put(id, data);
    cache.set(id, data);
    if (!(await upload(id, data))) pending.set([...pending.list(), id]);
    return id;
  }

  async function remove(id) {
    if (!id) return;
    cache.delete(id);
    pending.set(pending.list().filter((x) => x !== id));
    await local.del(id).catch(() => {});
    if (window.cloudImages) window.cloudImages.del(id).catch(() => {});
  }

  // Täidab kõik <img data-img="..."> src-id. Käib ise iga lehe muutuse peale (MutationObserver).
  function hydrate(root = document) {
    root.querySelectorAll('img[data-img]').forEach(async (el) => {
      const id = el.dataset.img;
      if (el.dataset.imgShown === id) return;
      el.dataset.imgShown = id;
      const data = await url(id);
      if (el.dataset.img !== id) return;
      if (data) el.src = data;
      el.classList.toggle('img-missing', !data);
    });
  }
  new MutationObserver(() => hydrate()).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-img'] });

  // sync.js kutsub, kui pilv on kasutatav: laadi ootel pildid üles ja proovi puuduvad uuesti
  async function cloudReady() {
    const left = [];
    for (const id of pending.list()) {
      const data = await local.get(id).catch(() => null);
      if (data && !(await upload(id, data))) left.push(id);
    }
    pending.set(left);
    for (const [id, data] of cache) if (!data) cache.delete(id);
    document.querySelectorAll('img.img-missing[data-img]').forEach((el) => delete el.dataset.imgShown);
    hydrate();
  }

  // Väljalogimisel (sync.js): kustuta selle seadme pildid. Pilves jäävad alles.
  async function clearLocal() {
    cache.clear();
    try { localStorage.removeItem(PENDING_KEY); } catch { /* pole hullu */ }
    const open = dbPromise;
    dbPromise = null;
    if (open) (await open.catch(() => null))?.close(); // lahtine ühendus takistaks kustutamist
    await new Promise((resolve) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  }

  window.images = { add, url, remove, hydrate, cloudReady, clearLocal };
})();
