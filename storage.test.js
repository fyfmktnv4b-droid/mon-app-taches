// storage.js : mise à niveau de la base locale (version 2 -> 3) et copie de
// l'agenda (agenda_cache). Le tout contre fakeIndexedDB.js : voir ce qu'il
// imite et ce qu'il n'imite pas en tête de ce fichier.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeIndexedDB } from "./fakeIndexedDB.js";
import { cacheOwner } from "./lastUserLogic.js";

globalThis.indexedDB = fakeIndexedDB();
const storage = await import("./storage.js");

const DB = "mon-app-taches";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const tick = () => new Promise((ok) => setTimeout(ok, 0));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

beforeEach(() => {
  globalThis.indexedDB = fakeIndexedDB();
});

// --- Accès direct à la base, hors de storage.js ------------------------------------

function openRaw(version, upgrade) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, version);
    req.onupgradeneeded = (e) => upgrade?.(req.result, e);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function txEnd(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
async function readAll(db, store) {
  const req = db.transaction(store).objectStore(store).getAll();
  await settle();
  return req.result;
}
async function putRaw(store, row) {
  const db = await openRaw();
  const tx = db.transaction(store, "readwrite");
  tx.objectStore(store).put(row);
  await txEnd(tx);
  db.close();
}
async function rawRows(store) {
  const db = await openRaw();
  const rows = await readAll(db, store);
  db.close();
  return rows;
}

// Schéma de la version 2, figé tel qu'il est sur les appareils aujourd'hui.
const V2_SCHEMA = (db) => {
  db.createObjectStore("tasks_cache", { keyPath: "id" });
  db.createObjectStore("pending_mutations", { keyPath: "queueId", autoIncrement: true });
  db.createObjectStore("routines_cache", { keyPath: "local_date" });
};

// Données de forme réelle (colonnes de tasks et daily_routines ; modifications de sync.js).
const TASKS = [
  { id: "0b5d7c2e-1f1a-4c3e-9a51-0c7a3d9e2b01", user_id: USER_A, text: "Appeler le garage", urgent: true, important: false, done: false, reminder_time: "09:30:00", created_at: "2026-11-20T08:00:00.000Z", completed_at: null, updated_at: "2026-11-20T08:00:00.000Z", last_triaged_on: "2026-11-20", important_since: null },
  { id: "5e8f1a90-2b3c-4d5e-8f60-71a2b3c4d5e6", user_id: USER_A, text: "Lire le chapitre 3", urgent: null, important: null, done: false, reminder_time: null, created_at: "2026-11-21T07:10:00.000Z", completed_at: null, updated_at: "2026-11-21T07:10:00.000Z", last_triaged_on: null, important_since: null },
  { id: "9c0d1e2f-3a4b-4c5d-9e6f-a7b8c9d0e1f2", user_id: USER_A, text: "Payer la facture", urgent: false, important: true, done: true, reminder_time: null, created_at: "2026-11-18T19:00:00.000Z", completed_at: "2026-11-22T10:00:00.000Z", updated_at: "2026-11-22T10:00:00.000Z", last_triaged_on: "2026-11-19", important_since: "2026-11-19" },
];
const OPTIMISTIC = { id: "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f", user_id: USER_A, text: "Hors-ligne", urgent: null, important: null, done: false, completed_at: null, created_at: "2026-11-23T06:00:00.000Z" };
const QUEUE = [
  { type: "create", rawText: "Hors-ligne", tasks: [OPTIMISTIC] },
  { type: "setTag", id: TASKS[1].id, tagName: "urgent", value: true },
  { type: "setFields", id: TASKS[0].id, fields: { urgent: false, important: true } },
  { type: "setReminderTime", id: TASKS[1].id, reminderTime: "18:00" },
  { type: "setDone", id: TASKS[0].id, done: true, completedAt: "2026-11-23T06:05:00.000Z" },
  { type: "delete", id: TASKS[2].id },
];
const ROUTINES = [
  { user_id: USER_A, local_date: "2026-11-22", checks: { eau: true, sport: false }, created_at: "2026-11-22T06:00:00.000Z", updated_at: "2026-11-22T21:00:00.000Z" },
  { user_id: USER_A, local_date: "2026-11-23", checks: {}, created_at: "2026-11-23T06:00:00.000Z", updated_at: "2026-11-23T06:00:00.000Z" },
];

// Une base en version 2, remplie comme sur l'iPhone. La file a eu des
// modifications envoyées puis retirées : ses clés ne commencent pas à 1.
async function seedVersion2() {
  const db = await openRaw(2, V2_SCHEMA);
  const tx = db.transaction(["tasks_cache", "pending_mutations", "routines_cache"], "readwrite");
  for (const t of TASKS) tx.objectStore("tasks_cache").put(t);
  for (const r of ROUTINES) tx.objectStore("routines_cache").put(r);
  const queue = tx.objectStore("pending_mutations");
  queue.add({ type: "delete", id: "déjà-envoyée-1" });
  queue.add({ type: "delete", id: "déjà-envoyée-2" });
  queue.delete(1);
  queue.delete(2);
  for (const m of QUEUE) queue.add(m);
  await txEnd(tx);
  const before = {
    tasks: await readAll(db, "tasks_cache"),
    queue: await readAll(db, "pending_mutations"),
    routines: await readAll(db, "routines_cache"),
  };
  db.close();
  return before;
}

// --- Mise à niveau 2 -> 3 -------------------------------------------------------------

test("upgrade 2 -> 3: every store and every row is kept as it was, the queue in its order; the new store is empty", async () => {
  const before = await seedVersion2();
  assert.deepEqual(before.queue.map((m) => m.queueId), [3, 4, 5, 6, 7, 8]);

  assert.deepEqual(await storage.getCachedTasks(), before.tasks);
  assert.deepEqual(await storage.getPendingMutations(), before.queue);
  assert.deepEqual(await storage.getCachedRoutines(), before.routines);
  assert.deepEqual((await storage.getPendingMutations()).map(({ queueId, ...m }) => m), QUEUE, "contenu de la file intact");

  const db = await openRaw();
  assert.equal(db.version, 3);
  for (const store of ["tasks_cache", "pending_mutations", "routines_cache", "agenda_cache"]) assert.equal(db.objectStoreNames.contains(store), true, store);
  assert.deepEqual(await readAll(db, "agenda_cache"), []);
  db.close();
});

test("upgrade 2 -> 3: the queue keeps counting after the upgrade — a new change goes AFTER the old ones", async () => {
  await seedVersion2();
  await storage.enqueueMutation({ type: "delete", id: "nouvelle" });
  const ids = (await storage.getPendingMutations()).map((m) => m.queueId);
  assert.deepEqual(ids, [3, 4, 5, 6, 7, 8, 9]);
});

test("upgrade: a new device gets the four stores at version 3; opening again changes nothing", async () => {
  assert.deepEqual(await storage.getCachedTasks(), []);
  await storage.setCachedTasks(TASKS);
  assert.deepEqual(await storage.getCachedTasks(), TASKS.slice().sort((a, b) => (a.id < b.id ? -1 : 1)));
  const db = await openRaw();
  assert.equal(db.version, 3);
  for (const store of ["tasks_cache", "pending_mutations", "routines_cache", "agenda_cache"]) assert.equal(db.objectStoreNames.contains(store), true, store);
  db.close();
  assert.equal((await storage.getCachedTasks()).length, 3);
});

test("upgrade: a version-1 database (tasks and queue only) also reaches version 3 with its data", async () => {
  const db1 = await openRaw(1, (db) => {
    db.createObjectStore("tasks_cache", { keyPath: "id" });
    db.createObjectStore("pending_mutations", { keyPath: "queueId", autoIncrement: true });
  });
  const tx = db1.transaction(["tasks_cache", "pending_mutations"], "readwrite");
  tx.objectStore("tasks_cache").put(TASKS[0]);
  tx.objectStore("pending_mutations").add(QUEUE[0]);
  await txEnd(tx);
  db1.close();
  assert.deepEqual(await storage.getCachedTasks(), [TASKS[0]]);
  assert.deepEqual(await storage.getPendingMutations(), [{ ...QUEUE[0], queueId: 1 }]);
  assert.deepEqual(await storage.getCachedRoutines(), []);
  assert.equal(await storage.getAgendaCache(USER_A), null);
});

test("DB_VERSION never goes down: storage.js asks for 3 or more", () => {
  const source = readFileSync(new URL("./storage.js", import.meta.url), "utf8");
  const found = /const DB_VERSION = (\d+);/.exec(source);
  assert.ok(found, "DB_VERSION introuvable");
  assert.ok(Number(found[1]) >= 3, `DB_VERSION = ${found[1]} : une base déjà en 3 ne s'ouvrirait plus (VersionError)`);
});

test("why DB_VERSION must never go down: once at version 3, an app that asks for version 2 cannot open the base at all", async () => {
  await seedVersion2();
  await storage.getCachedTasks();
  await assert.rejects(openRaw(2), { name: "VersionError" });
  assert.equal((await storage.getCachedTasks()).length, 3, "la nouvelle app, elle, l'ouvre toujours");
});

test("another window keeps the old version open: the call is refused with a clear message, then works once it is closed, data intact", async () => {
  const before = await seedVersion2();
  const oldWindow = await openRaw(2); // ancienne app : ne ferme pas sa connexion
  await assert.rejects(storage.getCachedTasks(), /ferme les autres onglets/);
  oldWindow.close();
  await settle();
  assert.deepEqual(await storage.getCachedTasks(), before.tasks);
  assert.deepEqual(await storage.getPendingMutations(), before.queue);
});

// --- Copie de l'agenda -------------------------------------------------------------------

const DAYS = { "2026-11-23": [{ id: "e1", calendarId: "primary", start: "09:00", end: "09:30", title: "Dentiste" }], "2026-11-24": [] };
const LINK = { status: "active", calendarList: true, selectedCount: 2 };
const READ = { fetchedAt: "2026-11-23T07:12:00.000Z", days: DAYS };

test("agenda: nothing stored — null", async () => {
  assert.equal(await storage.getAgendaCache(USER_A), null);
});

test("agenda: the link alone (just linked, nothing read yet) — status, list right, number of calendars, no days", async () => {
  await storage.saveAgendaLink(USER_A, LINK);
  assert.deepEqual(await storage.getAgendaCache(USER_A), { status: "active", calendarList: true, selectedCount: 2, fetchedAt: null, days: null });
});

test("agenda: a read replaces the days and keeps the link; the next read replaces everything (no history)", async () => {
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.saveAgendaRead(USER_A, READ);
  assert.deepEqual(await storage.getAgendaCache(USER_A), { ...LINK, ...READ });
  const later = { fetchedAt: "2026-11-23T09:00:00.000Z", days: { "2026-11-23": [], "2026-11-24": [] } };
  await storage.saveAgendaRead(USER_A, later);
  assert.deepEqual(await storage.getAgendaCache(USER_A), { ...LINK, ...later });
  assert.equal((await rawRows("agenda_cache")).length, 1, "une seule ligne");
});

test("agenda: a new status keeps the days already read for the same account", async () => {
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.saveAgendaRead(USER_A, READ);
  await storage.saveAgendaLink(USER_A, { status: "reconnect", calendarList: false, selectedCount: 1 });
  assert.deepEqual(await storage.getAgendaCache(USER_A), { status: "reconnect", calendarList: false, selectedCount: 1, ...READ });
});

test("agenda: a read with no link stored yet is kept, the link facts unknown (null)", async () => {
  await storage.saveAgendaRead(USER_A, READ);
  assert.deepEqual(await storage.getAgendaCache(USER_A), { status: "active", calendarList: null, selectedCount: null, ...READ });
});

test("agenda: the row carries the account given to storage.js, never one slipped into the data", async () => {
  await storage.saveAgendaLink(USER_A, { ...LINK, user_id: USER_B });
  await storage.saveAgendaRead(USER_A, { ...READ, user_id: USER_B });
  const [row] = await rawRows("agenda_cache");
  assert.equal(row.user_id, USER_A);
  assert.deepEqual(Object.keys(row).sort(), ["calendarList", "days", "fetchedAt", "key", "selectedCount", "status", "user_id"]);
});

test("agenda: a row of ANOTHER account is refused and erased", async () => {
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.saveAgendaRead(USER_A, READ);
  assert.equal(await storage.getAgendaCache(USER_B), null);
  assert.deepEqual(await rawRows("agenda_cache"), [], "effacée, pas seulement cachée");
  assert.equal(await storage.getAgendaCache(USER_A), null);
});

test("agenda: « hole H » — A signed out offline without the local data being cleared, task cache empty: B never gets A's agenda", async () => {
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.saveAgendaRead(USER_A, READ);
  // Le cache des tâches est vide : il ne peut pas dire à qui appartient la base.
  assert.equal(cacheOwner(await storage.getCachedTasks()), null);
  assert.equal(await storage.getAgendaCache(USER_B), null);
  assert.deepEqual(await rawRows("agenda_cache"), []);
});

test("agenda: writing for B replaces A's row — B never inherits A's days or link facts", async () => {
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.saveAgendaRead(USER_A, READ);
  await storage.saveAgendaLink(USER_B, { status: "active", calendarList: false, selectedCount: 1 });
  assert.deepEqual(await storage.getAgendaCache(USER_B), { status: "active", calendarList: false, selectedCount: 1, fetchedAt: null, days: null });
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.saveAgendaRead(USER_A, READ);
  const bRead = { fetchedAt: "2026-11-23T08:00:00.000Z", days: { "2026-11-23": [], "2026-11-24": [] } };
  await storage.saveAgendaRead(USER_B, bRead);
  assert.deepEqual(await storage.getAgendaCache(USER_B), { status: "active", calendarList: null, selectedCount: null, ...bRead });
});

test("agenda: a malformed row is refused and erased", async () => {
  await storage.getCachedTasks(); // crée la base en version 3
  const good = { key: "agenda", user_id: USER_A, status: "active", calendarList: true, selectedCount: 1, fetchedAt: READ.fetchedAt, days: DAYS };
  for (const bad of [
    { ...good, user_id: undefined }, { ...good, user_id: "" }, { ...good, status: "linked" }, { ...good, days: [] },
    { ...good, fetchedAt: 42 }, { ...good, fetchedAt: "hier" }, { ...good, fetchedAt: null }, { ...good, days: null },
    { ...good, calendarList: "oui" }, { ...good, selectedCount: -1 }, { ...good, selectedCount: 1.5 }, { ...good, days: { "2026-11-23": "x" } },
  ]) {
    await putRaw("agenda_cache", bad);
    assert.equal(await storage.getAgendaCache(USER_A), null, JSON.stringify(bad).slice(0, 80));
    assert.deepEqual(await rawRows("agenda_cache"), []);
  }
  await putRaw("agenda_cache", good);
  assert.notEqual(await storage.getAgendaCache(USER_A), null, "la bonne ligne passe");
});

test("agenda: without a valid account, nothing is read, nothing is erased, nothing is written", async () => {
  await storage.saveAgendaLink(USER_A, LINK);
  for (const nobody of [null, undefined, "", 42]) {
    assert.equal(await storage.getAgendaCache(nobody), null);
    await assert.rejects(storage.saveAgendaLink(nobody, LINK));
    await assert.rejects(storage.saveAgendaRead(nobody, READ));
  }
  assert.equal((await rawRows("agenda_cache")).length, 1, "la ligne de A n'est pas effacée faute de compte");
  assert.notEqual(await storage.getAgendaCache(USER_A), null);
});

test("agenda: bad data is refused before anything is written", async () => {
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.saveAgendaRead(USER_A, READ);
  for (const bad of [{ fetchedAt: "hier", days: DAYS }, { fetchedAt: READ.fetchedAt, days: [] }, { fetchedAt: READ.fetchedAt, days: null }, { fetchedAt: READ.fetchedAt, days: { d: "x" } }, null]) {
    await assert.rejects(storage.saveAgendaRead(USER_A, bad), undefined, JSON.stringify(bad));
  }
  for (const bad of [{ ...LINK, status: "linked" }, { ...LINK, calendarList: "oui" }, { ...LINK, selectedCount: -2 }, null]) {
    await assert.rejects(storage.saveAgendaLink(USER_A, bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(await storage.getAgendaCache(USER_A), { ...LINK, ...READ });
});

test("agenda: clearAgendaCache erases the copy and nothing else", async () => {
  await storage.setCachedTasks(TASKS);
  await storage.enqueueMutation(QUEUE[0]);
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.clearAgendaCache();
  assert.equal(await storage.getAgendaCache(USER_A), null);
  assert.equal((await storage.getCachedTasks()).length, 3);
  assert.equal((await storage.getPendingMutations()).length, 1);
});

test("clearLocalData (sign-out, change of account) empties all FOUR stores", async () => {
  await storage.setCachedTasks(TASKS);
  await storage.enqueueMutation(QUEUE[0]);
  await storage.setCachedRoutine(ROUTINES[0]);
  await storage.saveAgendaLink(USER_A, LINK);
  await storage.saveAgendaRead(USER_A, READ);
  await storage.clearLocalData();
  for (const store of ["tasks_cache", "pending_mutations", "routines_cache", "agenda_cache"]) assert.deepEqual(await rawRows(store), [], store);
});
