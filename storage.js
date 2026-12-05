const DB_NAME = "mon-app-taches";
// v1 -> v2 : ajout de ROUTINES_STORE ; v2 -> v3 : ajout de AGENDA_STORE.
// Ce numéro DOIT être incrémenté pour tout nouveau store, sinon
// onupgradeneeded ne se déclenche jamais sur un appareil où l'app est déjà
// installée (l'iPhone), le store n'y est jamais créé, et la fonction échoue
// hors-ligne alors qu'elle marche sur un appareil neuf.
// Il ne REDESCEND JAMAIS, même pour revenir à une ancienne version de l'app :
// une base en v3 refuse une ouverture en v2 (VersionError), et l'app perdrait
// tout accès à sa file hors-ligne et à ses copies. Un retour en arrière garde
// donc ce fichier tel quel (storage.test.js le vérifie).
const DB_VERSION = 3;
const TASKS_STORE = "tasks_cache";
const QUEUE_STORE = "pending_mutations";
const ROUTINES_STORE = "routines_cache";
const AGENDA_STORE = "agenda_cache";
// Repère « tâches lues sur le serveur » (localStorage, voir lastUser.js). Il
// accompagne la copie des tâches : effacé avec elle, par clearLocalData.
export const TASKS_READ_KEY = "mon-app-taches.tasksRead";

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    // Les gardes `contains` rendent l'upgrade idempotent : une base neuve crée
    // les quatre stores, une base plus ancienne ne crée que ceux qui manquent.
    // L'upgrade ne fait QUE créer : il ne vide, ne supprime ni ne recrée aucun
    // store existant (la file hors-ligne y survit telle quelle).
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TASKS_STORE)) {
        db.createObjectStore(TASKS_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        db.createObjectStore(QUEUE_STORE, { keyPath: "queueId", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(ROUTINES_STORE)) {
        db.createObjectStore(ROUTINES_STORE, { keyPath: "local_date" });
      }
      if (!db.objectStoreNames.contains(AGENDA_STORE)) {
        db.createObjectStore(AGENDA_STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      // Sans ça, cette connexion resterait ouverte et bloquerait la PROCHAINE
      // montée de version (les connexions ne sont jamais fermées ailleurs).
      db.onversionchange = () => db.close();
      resolve(db);
    };
    // Un onglet encore ouvert sur l'ancienne version retient la base en v1 et
    // fait attendre l'upgrade indéfiniment. On rejette plutôt que de laisser
    // l'appel pendre : les appelants savent se rabattre ou afficher une erreur.
    request.onblocked = () =>
      reject(new Error("Base de données occupée — ferme les autres onglets de l'app."));
    request.onerror = () => reject(request.error);
  });
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Fin d'une transaction d'écriture : tenue si elle s'est terminée, rejetée si
// elle a été annulée (ses écritures sont alors défaites par le navigateur).
function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Transaction annulée"));
  });
}

export async function getCachedTasks() {
  const db = await openDb();
  const tx = db.transaction(TASKS_STORE, "readonly");
  return requestToPromise(tx.objectStore(TASKS_STORE).getAll());
}

export async function setCachedTasks(tasks) {
  const db = await openDb();
  const tx = db.transaction(TASKS_STORE, "readwrite");
  const store = tx.objectStore(TASKS_STORE);
  store.clear();
  for (const task of tasks) {
    store.put(task);
  }
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Une entrée par jour, clé = local_date. On ne purge pas : une routine pèse
// quelques octets, et garder les jours passés en cache sert l'export.
export async function getCachedRoutine(localDate) {
  const db = await openDb();
  const tx = db.transaction(ROUTINES_STORE, "readonly");
  const found = await requestToPromise(tx.objectStore(ROUTINES_STORE).get(localDate));
  return found ?? null;
}

export async function getCachedRoutines() {
  const db = await openDb();
  const tx = db.transaction(ROUTINES_STORE, "readonly");
  return requestToPromise(tx.objectStore(ROUTINES_STORE).getAll());
}

export async function setCachedRoutine(routine) {
  const db = await openDb();
  const tx = db.transaction(ROUTINES_STORE, "readwrite");
  tx.objectStore(ROUTINES_STORE).put(routine);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getPendingMutations() {
  const db = await openDb();
  const tx = db.transaction(QUEUE_STORE, "readonly");
  return requestToPromise(tx.objectStore(QUEUE_STORE).getAll());
}

export async function enqueueMutation(mutation) {
  const db = await openDb();
  const tx = db.transaction(QUEUE_STORE, "readwrite");
  return requestToPromise(tx.objectStore(QUEUE_STORE).add(mutation));
}

// Called on sign-out: the cache and queue are global, so without this a next
// user on a shared device would see the previous user's tasks and have their
// leftover queued mutations replayed against the new account.
export async function clearLocalData() {
  // D'abord : si l'effacement échoue, mieux vaut « jamais lue » que « lue ».
  try {
    localStorage.removeItem(TASKS_READ_KEY);
  } catch (_err) {
    // localStorage inaccessible : il n'y a pas de repère non plus.
  }
  const db = await openDb();
  const stores = [TASKS_STORE, QUEUE_STORE, ROUTINES_STORE, AGENDA_STORE];
  const tx = db.transaction(stores, "readwrite");
  for (const store of stores) tx.objectStore(store).clear();
  return transactionDone(tx);
}

export async function removeMutation(queueId) {
  const db = await openDb();
  const tx = db.transaction(QUEUE_STORE, "readwrite");
  tx.objectStore(QUEUE_STORE).delete(queueId);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// --- Copie de l'agenda Google ------------------------------------------------
// UNE ligne (clé "agenda"), marquée du compte qui l'a écrite :
//   { key, user_id, status: "active" | "reconnect", calendarList: booléen | null,
//     selectedCount: entier >= 0 | null, fetchedAt: date ISO | null,
//     days: { "AAAA-MM-JJ": [événements] } | null }
// Sa présence veut dire « lié » pour ce compte : le bandeau peut s'afficher à
// la première image, sans appel. Rien d'autre n'est rangé : ni jeton (l'app
// n'en reçoit jamais), ni noms ni identifiants d'agendas (leur nombre
// seulement), ni historique (chaque lecture remplace la précédente).
// Le compte est toujours celui passé en paramètre, jamais un champ des données.
// Une ligne d'un autre compte, ou mal formée, est refusée ET effacée dès
// qu'on la lit : même si une déconnexion n'a pas pu tout effacer (cache des
// tâches vide, cacheOwner() ne sait rien), le compte suivant ne la voit jamais.
const AGENDA_KEY = "agenda";
const AGENDA_STATUSES = ["active", "reconnect"];

const isAccount = (value) => typeof value === "string" && value !== "";
const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isInstant = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));
const isCount = (value) => value === null || (Number.isInteger(value) && value >= 0);
const isListRight = (value) => value === null || typeof value === "boolean";
const isDays = (value) => isPlain(value) && Object.values(value).every(Array.isArray);

function isAgendaRow(row, userId) {
  return isPlain(row) && row.key === AGENDA_KEY && row.user_id === userId
    && AGENDA_STATUSES.includes(row.status) && isListRight(row.calendarList) && isCount(row.selectedCount)
    && ((row.fetchedAt === null && row.days === null) || (isInstant(row.fetchedAt) && isDays(row.days)));
}

function requireAccount(userId) {
  if (!isAccount(userId)) throw new Error("Copie de l'agenda : compte inconnu.");
}

// Lit la ligne et décide dans la MÊME transaction. `decide(mine)` reçoit la
// ligne valide de ce compte (ou null) et rend la ligne à écrire, ou undefined
// pour ne rien écrire. Une ligne présente mais pas valide pour ce compte est
// effacée dans tous les cas. Rend `mine`.
async function changeAgenda(userId, decide) {
  const db = await openDb();
  const tx = db.transaction(AGENDA_STORE, "readwrite");
  const store = tx.objectStore(AGENDA_STORE);
  let mine = null;
  const request = store.get(AGENDA_KEY);
  request.onsuccess = () => {
    const found = request.result;
    mine = isAgendaRow(found, userId) ? found : null;
    const next = decide(mine);
    if (next) store.put(next);
    else if (found !== undefined && mine === null) store.delete(AGENDA_KEY);
  };
  await transactionDone(tx);
  return mine;
}

// La copie de ce compte : { status, calendarList, selectedCount, fetchedAt, days }, ou null.
export async function getAgendaCache(userId) {
  if (!isAccount(userId)) return null;
  const mine = await changeAgenda(userId, () => undefined);
  if (!mine) return null;
  const { status, calendarList, selectedCount, fetchedAt, days } = mine;
  return { status, calendarList, selectedCount, fetchedAt, days };
}

// Ce que dit le serveur du lien (après « finish » ou « status ») ; les jours
// déjà lus par CE compte sont gardés.
export async function saveAgendaLink(userId, link) {
  requireAccount(userId);
  const { status, calendarList, selectedCount } = isPlain(link) ? link : {};
  if (!AGENDA_STATUSES.includes(status) || !isListRight(calendarList) || !isCount(selectedCount)) {
    throw new Error("Copie de l'agenda : lien mal formé.");
  }
  await changeAgenda(userId, (mine) => ({
    key: AGENDA_KEY, user_id: userId, status, calendarList, selectedCount,
    fetchedAt: mine?.fetchedAt ?? null, days: mine?.days ?? null,
  }));
}

// Une lecture réussie : ses jours remplacent les précédents. Une lecture qui
// réussit veut dire que le lien est actif.
export async function saveAgendaRead(userId, read) {
  requireAccount(userId);
  const { fetchedAt, days } = isPlain(read) ? read : {};
  if (!isInstant(fetchedAt) || !isDays(days)) throw new Error("Copie de l'agenda : lecture mal formée.");
  await changeAgenda(userId, (mine) => ({
    key: AGENDA_KEY, user_id: userId, status: "active",
    calendarList: mine?.calendarList ?? null, selectedCount: mine?.selectedCount ?? null,
    fetchedAt, days,
  }));
}

// « Délier » (dès que le serveur a répondu), ou lien défait ailleurs.
export async function clearAgendaCache() {
  const db = await openDb();
  const tx = db.transaction(AGENDA_STORE, "readwrite");
  tx.objectStore(AGENDA_STORE).clear();
  return transactionDone(tx);
}
