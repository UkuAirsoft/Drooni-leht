/* Pilve sünkroonimine Firebase'iga: samad andmed arvutis ja telefonis.
   Igaühel on oma ladu (ladu/{uid}); teiste jagatud ladusid saab ainult vaadata.
   Leht on lukus (body.locked, näha ainult sisselogimine), kuni sisse loginud kasutajal on ligipääs.
   Lukk ainult peidab lehe – andmeid kaitsevad firestore.rules ja väljalogimisel kustutatud koopia.
   Kui firebase-config.js on täitmata, töötab leht edasi ainult brauseri mäluga ja lukku pole. */
import { firebaseConfig, shares, coinAiUrl } from './firebase-config.js';

const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const SYNCED_KEY = 'drooni-ladu-synced-uid'; // kelle andmetega see seade on juba sünkroonitud
const LOCAL_KEYS = ['drooni-ladu-v1', SYNCED_KEY]; // väljalogimisel kustutatakse (valitud droon jms jäävad)
const OWN = 'own';
const $ = (id) => document.getElementById(id);

const hasData = (s) => s && (s.parts?.length || s.drones?.length || s.orders?.length || Object.keys(s.coins || {}).length);

// Lukus leht: tekst ja milline nupp näha ('in' = logi sisse, 'out' = logi välja, muidu kumbki)
function lock(text, show = null) {
  document.body.classList.add('locked');
  $('login-status').textContent = text;
  $('login-btn').hidden = show !== 'in';
  $('login-out').hidden = show !== 'out';
}
const unlock = () => document.body.classList.remove('locked');

if (firebaseConfig && firebaseConfig.apiKey) {
  start().catch((e) => {
    // nt internet puudub ja Firebase'i ei saa laadida
    $('login-btn').textContent = 'Proovi uuesti';
    $('login-btn').onclick = () => location.reload();
    lock('Ühendus ebaõnnestus: ' + e.message, 'in');
  });
} else {
  unlock();
}

async function start() {
  const [{ initializeApp }, auth, fs] = await Promise.all([
    import(SDK + 'firebase-app.js'),
    import(SDK + 'firebase-auth.js'),
    import(SDK + 'firebase-firestore.js'),
  ]);
  const app = initializeApp(firebaseConfig);
  const authApi = auth.getAuth(app);
  const db = fs.initializeFirestore(app, { localCache: fs.persistentLocalCache() });

  const btn = $('auth-btn');
  const status = $('sync-status');
  const select = $('ladu-select');
  btn.hidden = false;
  btn.textContent = 'Logi välja';
  btn.addEventListener('click', () => signOutAndClear());

  $('login-btn').addEventListener('click', () => {
    lock('Laadin…');
    auth.signInWithPopup(authApi, new auth.GoogleAuthProvider()).catch((e) => {
      const closed = e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request';
      lock(closed ? '' : 'Sisselogimine ebaõnnestus: ' + e.message, 'in');
    });
  });
  // Ligipääsuta konto: lihtsalt logi välja, selle konto andmeid pilves pole
  $('login-out').addEventListener('click', () => auth.signOut(authApi));

  let unsubscribe = null;
  let unsubMail = null;
  let ownRef = null;
  let user = null;
  let leaving = false; // väljalogimine käib, koopia kustutatakse

  let viewRef = null; // ladu, mida praegu vaadatakse (oma või jagatud)

  const stopWatching = () => {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    window.cloudSave = null;
  };

  // Väljalogimine: oota, kuni muudatused on pilves, siis kustuta selle seadme koopia (ladu, pildid, Firestore'i vahemälu)
  async function signOutAndClear() {
    if (!confirm('Logi välja? Andmed jäävad pilve alles, sellest seadmest kustutatakse koopia.')) return;
    leaving = true;
    lock('Saadan viimased muudatused pilve…');
    const sent = await Promise.race([
      Promise.all([window.images?.cloudReady(), fs.waitForPendingWrites(db)]).then(() => true, () => false),
      new Promise((resolve) => setTimeout(() => resolve(false), 15000)),
    ]);
    if (!sent && !confirm('Kõik muudatused pole veel pilve jõudnud (kas internet on olemas?).\nOK = logi ikkagi välja, saatmata muudatused lähevad kaduma.\nTühista = jää sisse.')) {
      leaving = false;
      unlock();
      return;
    }
    lock('Kustutan selle seadme koopia…');
    stopWatching();
    if (unsubMail) unsubMail();
    unsubMail = null;
    await auth.signOut(authApi).catch(() => {});
    await fs.terminate(db).catch(() => {});
    await fs.clearIndexedDbPersistence(db).catch(() => {}); // teine avatud vahekaart võib seda takistada
    await window.images?.clearLocal().catch(() => {});
    LOCAL_KEYS.forEach((k) => localStorage.removeItem(k));
    location.reload();
  }

  // Pildid (pildid.js): iga pilt on oma dokument ladu/{uid}/pildid/{id}, et lao dokument ei läheks liiga suureks
  const cloudImages = {
    get: async (id) => {
      const s = await fs.getDoc(fs.doc(viewRef, 'pildid', id));
      return s.exists() ? s.data().data : null;
    },
    put: (id, data) => fs.setDoc(fs.doc(ownRef, 'pildid', id), { data }),
    del: (id) => fs.deleteDoc(fs.doc(ownRef, 'pildid', id)),
  };

  // Andmed on üks JSON tekst, nii ei sega Firestore'i piirangud (nt undefined väärtused)
  const write = (state) => fs.setDoc(ownRef, {
    data: JSON.stringify(state),
    ownerName: user.displayName || user.email,
    viewers: (shares?.[user.email.toLowerCase()] || []).map((e) => e.toLowerCase()),
    updated: fs.serverTimestamp(),
  }).catch((e) => { status.textContent = 'Salvestamine ebaõnnestus: ' + e.message; });

  function watch(ref, readOnly) {
    stopWatching();
    viewRef = ref;
    window.cloudImages = cloudImages;
    window.images?.cloudReady();
    window.appState.setReadOnly(readOnly);
    if (!readOnly) window.cloudSave = write;
    unsubscribe = fs.onSnapshot(ref, { includeMetadataChanges: true }, (s) => {
      status.textContent = s.metadata.hasPendingWrites ? 'Ootab internetti…'
        : s.metadata.fromCache ? 'Ühenduseta – muudatused saadetakse hiljem'
        : readOnly ? 'Ainult vaatamiseks'
        : `Sünkroonitud · ${user.email}`;
      if (!s.exists() || s.metadata.hasPendingWrites) return;
      const json = s.data().data;
      if (json !== JSON.stringify(window.appState.get())) window.appState.replace(JSON.parse(json), !readOnly);
    }, (e) => { status.textContent = 'Ligipääs puudub: ' + e.message; });
  }

  select.addEventListener('change', () => {
    if (select.value === OWN) {
      window.appState.restoreLocal(); // oma andmed brauseri mälust, pilv uuendab need kohe
      watch(ownRef, false);
    } else {
      watch(fs.doc(db, 'ladu', select.value), true);
    }
  });

  auth.onAuthStateChanged(authApi, async (u) => {
    stopWatching();
    window.cloudImages = null;
    if (unsubMail) unsubMail();
    unsubMail = null;
    window.appState.setMailbox([], null);
    user = u;
    // Mündi foto saadetakse koos sisselogimise tõendiga Apps Scriptile, mis küsib Claude'ilt, mis münt see on
    window.coinIdentify = u && coinAiUrl ? async (image) => {
      const r = await fetch(coinAiUrl, { method: 'POST', body: JSON.stringify({ idToken: await u.getIdToken(), image }) });
      return r.json();
    } : null;
    $('coin-photo-wrap').hidden = !window.coinIdentify;
    select.hidden = true;
    if (document.body.classList.contains('readonly')) {
      window.appState.setReadOnly(false);
      window.appState.restoreLocal();
    }
    status.textContent = user ? 'Ühendan…' : '';
    // Välja logitud (ka ootamatult): lukus. Koopiat kustutatakse ainult nupuga välja logides.
    if (!user) {
      if (leaving) lock('Kustutan selle seadme koopia…');
      else lock('', 'in');
      return;
    }
    lock('Laadin…');

    ownRef = fs.doc(db, 'ladu', user.uid);
    try {
      // Oma lao lugemine on ühtlasi ligipääsu kontroll: firestore.rules lubab ainult lubatud aadresse
      const snap = await fs.getDoc(ownRef);
      if (user !== u) return; // vahepeal logiti välja või teise kontoga
      const local = window.appState.get();
      const cloud = snap.exists() ? JSON.parse(snap.data().data) : null;
      const firstTime = localStorage.getItem(SYNCED_KEY) !== user.uid;
      if (!hasData(cloud)) {
        // pilv tühi: laadi selle seadme andmed üles
      } else if (firstTime && hasData(local) && JSON.stringify(local) !== JSON.stringify(cloud)
        && !confirm('Pilves on juba andmed. OK = kasuta pilve andmeid (selle seadme andmed asendatakse).\nTühista = laadi selle seadme andmed pilve (pilve andmed asendatakse).')) {
        // jäta selle seadme andmed
      } else {
        window.appState.replace(cloud);
      }
      // uuendab ka seda, kellega ladu jagatakse. Ei oota: ilma internetita jõuab pilve hiljem.
      write(window.appState.get()).then(() => localStorage.setItem(SYNCED_KEY, u.uid));
    } catch (e) {
      if (user !== u) return;
      lock(e.code === 'permission-denied' ? `Sellel kontol (${u.email}) pole ligipääsu.`
        : 'Ühendus ebaõnnestus: ' + e.message, 'out');
      return;
    }
    watch(ownRef, false);
    unlock();

    // Tellimuskirjad Gmailist (meil/Kood.gs), mida pole veel lattu lisatud
    unsubMail = fs.onSnapshot(
      fs.query(fs.collection(db, 'postkast'), fs.where('owner', '==', user.email.toLowerCase())),
      (s) => window.appState.setMailbox(s.docs.map((d) => ({ id: d.id, ...d.data() })),
        (id) => fs.deleteDoc(fs.doc(db, 'postkast', id)).catch((e) => alert('Kirja peitmine ebaõnnestus: ' + e.message))),
      () => { /* postkasti pole või ligipääs puudub */ });

    // Teiste ladud, mida sellel kasutajal on lubatud vaadata
    try {
      const shared = await fs.getDocs(fs.query(fs.collection(db, 'ladu'),
        fs.where('viewers', 'array-contains', user.email.toLowerCase())));
      if (user !== u) return;
      const others = shared.docs.filter((d) => d.id !== user.uid);
      if (others.length) {
        select.innerHTML = `<option value="${OWN}">Minu ladu</option>`
          + others.map((d) => `<option value="${d.id}">${escapeHtml(d.data().ownerName || 'Jagatud ladu')} (vaatamine)</option>`).join('');
        select.hidden = false;
      }
    } catch { /* jagatud ladusid pole */ }
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
