// Le faux IndexedDB (tests Node seulement) doit se comporter comme le vrai sur
// les points dont dépendent les tests de storage.js : version plus basse
// refusée, autre fenêtre qui bloque une montée de version, transaction qui
// attend les demandes faites dans ses rappels, erreur qui annule la transaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeIndexedDB } from "./fakeIndexedDB.js";

const tick = () => new Promise((ok) => setTimeout(ok, 0));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

// Ouvre et attend la fin : { db, events } où events liste ce qui s'est passé.
function open(idb, name, version, { upgrade } = {}) {
  const events = [];
  const req = idb.open(name, version);
  const done = new Promise((resolve) => {
    req.onupgradeneeded = (e) => { events.push(`upgrade ${e.oldVersion}->${e.newVersion}`); upgrade?.(req.result, req, e); };
    req.onsuccess = () => { events.push("success"); resolve({ db: req.result, events, req }); };
    req.onerror = () => { events.push(`error ${req.error?.name}`); resolve({ db: null, events, req }); };
    req.onblocked = (e) => { events.push(`blocked ${e.oldVersion}->${e.newVersion}`); };
  });
  return { req, events, done };
}

function txDone(tx) {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve("complete");
    tx.onabort = () => resolve(`abort ${tx.error?.name}`);
  });
}

async function seeded(idb) {
  const { db } = await open(idb, "base", 1, { upgrade: (d) => d.createObjectStore("rows", { keyPath: "id" }) }).done;
  const tx = db.transaction("rows", "readwrite");
  tx.objectStore("rows").put({ id: "a", n: 1 });
  await txDone(tx);
  return db;
}

test("a database cannot be opened with a LOWER version: VersionError, no upgrade, nothing changed", async () => {
  const idb = fakeIndexedDB();
  const first = await open(idb, "base", 3, { upgrade: (d) => d.createObjectStore("rows", { keyPath: "id" }) }).done;
  first.db.close();
  const older = await open(idb, "base", 2).done;
  assert.deepEqual(older.events, ["error VersionError"]);
  const again = await open(idb, "base", 3).done;
  assert.deepEqual(again.events, ["success"]);
  assert.equal(again.db.version, 3);
  assert.equal(again.db.objectStoreNames.contains("rows"), true);
});

test("upgrade: the event carries the old and the new version (0 for a new database)", async () => {
  const idb = fakeIndexedDB();
  const fresh = await open(idb, "base", 2, { upgrade: (d) => d.createObjectStore("rows", { keyPath: "id" }) }).done;
  assert.deepEqual(fresh.events, ["upgrade 0->2", "success"]);
  fresh.db.close();
  const up = await open(idb, "base", 3).done;
  assert.deepEqual(up.events, ["upgrade 2->3", "success"]);
  up.db.close();
  assert.deepEqual((await open(idb, "base", 3).done).events, ["success"], "même version : pas de mise à niveau");
});

test("another window that keeps the old version open BLOCKS the upgrade, which goes on as soon as it closes", async () => {
  const idb = fakeIndexedDB();
  const oldWindow = await seeded(idb); // ne réagit pas à versionchange (ancienne app)
  let warned = 0;
  oldWindow.onversionchange = () => { warned++; };
  const upgrade = open(idb, "base", 2);
  await settle();
  assert.equal(warned, 1, "la fenêtre ouverte est prévenue");
  assert.deepEqual(upgrade.events, ["blocked 1->2"], "ni mise à niveau ni succès tant qu'elle reste ouverte");
  oldWindow.close();
  const { db, events } = await upgrade.done;
  assert.deepEqual(events, ["blocked 1->2", "upgrade 1->2", "success"]);
  assert.equal(db.version, 2);
});

test("a window that closes itself on versionchange does not block", async () => {
  const idb = fakeIndexedDB();
  const polite = await seeded(idb);
  polite.onversionchange = () => polite.close();
  const { events } = await open(idb, "base", 2).done;
  assert.deepEqual(events, ["upgrade 1->2", "success"]);
  assert.throws(() => polite.transaction("rows"), { name: "InvalidStateError" }, "une connexion fermée ne sert plus");
});

test("a transaction waits for the requests made in its callbacks (read, then write) before completing", async () => {
  const idb = fakeIndexedDB();
  const db = await seeded(idb);
  const order = [];
  const tx = db.transaction("rows", "readwrite");
  const store = tx.objectStore("rows");
  store.get("a").onsuccess = (e) => {
    order.push(`lu ${e.target.result.n}`);
    store.put({ id: "a", n: 2 }).onsuccess = () => {
      order.push("écrit");
      store.delete("absent").onsuccess = () => order.push("effacé");
    };
  };
  tx.oncomplete = () => order.push("fin");
  await settle();
  assert.deepEqual(order, ["lu 1", "écrit", "effacé", "fin"]);
  const check = db.transaction("rows").objectStore("rows").get("a");
  await settle();
  assert.deepEqual(check.result, { id: "a", n: 2 });
});

test("a failing request aborts its transaction: no oncomplete, and its earlier writes are undone", async () => {
  const idb = fakeIndexedDB();
  const db = await seeded(idb);
  const tx = db.transaction("rows", "readwrite");
  const store = tx.objectStore("rows");
  store.put({ id: "b", n: 9 });
  store.clear();
  let txError = null;
  tx.onerror = () => { txError = tx.error?.name ?? "?"; };
  const failing = store.add({ id: "c" });
  store.add({ id: "c" }); // même clé : ConstraintError
  const end = txDone(tx);
  assert.equal(await end, "abort ConstraintError");
  assert.equal(txError, "ConstraintError");
  assert.equal(failing.error, null);
  const all = db.transaction("rows").objectStore("rows").getAll();
  await settle();
  assert.deepEqual(all.result, [{ id: "a", n: 1 }], "rien de la transaction annulée ne reste");
});

test("a read-only transaction refuses writes; an unknown store is refused", async () => {
  const idb = fakeIndexedDB();
  const db = await seeded(idb);
  assert.throws(() => db.transaction("rows").objectStore("rows").put({ id: "x" }), { name: "ReadOnlyError" });
  assert.throws(() => db.transaction("absent", "readwrite"), { name: "NotFoundError" });
  assert.throws(() => db.transaction("rows").objectStore("autre"), { name: "NotFoundError" });
});

test("upgrade: the upgrade transaction reaches the existing stores, and a store can be deleted", async () => {
  const idb = fakeIndexedDB();
  (await seeded(idb)).close();
  const { db } = await open(idb, "base", 2, {
    upgrade: (d, req) => {
      req.transaction.objectStore("rows").put({ id: "z", n: 26 });
      d.createObjectStore("other", { keyPath: "k" });
      d.deleteObjectStore("other");
    },
  }).done;
  assert.equal(db.objectStoreNames.contains("other"), false);
  const all = db.transaction("rows").objectStore("rows").getAll();
  await settle();
  assert.deepEqual(all.result.map((r) => r.id), ["a", "z"]);
  assert.throws(() => db.createObjectStore("hors", { keyPath: "id" }), { name: "InvalidStateError" }, "hors d'une mise à niveau");
});

test("autoIncrement keys keep growing, and getAll returns rows in key order", async () => {
  const idb = fakeIndexedDB();
  const { db } = await open(idb, "base", 1, { upgrade: (d) => d.createObjectStore("q", { keyPath: "queueId", autoIncrement: true }) }).done;
  const tx = db.transaction("q", "readwrite");
  const q = tx.objectStore("q");
  for (const n of [1, 2, 3]) q.add({ n });
  q.delete(2);
  q.add({ n: 4 });
  await txDone(tx);
  const all = db.transaction("q").objectStore("q").getAll();
  await settle();
  assert.deepEqual(all.result, [{ n: 1, queueId: 1 }, { n: 3, queueId: 3 }, { n: 4, queueId: 4 }]);
});
