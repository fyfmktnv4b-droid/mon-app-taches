import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fakeIndexedDB } from "./fakeIndexedDB.js";

// Lectures sans réseau (tasks.js, routines.js). Faux Supabase : chaque requête
// lancée est notée ; le vrai réseau est coupé.
globalThis.fetch = async () => {
  throw new TypeError("network disabled in tests");
};

// Les longs minuteurs (plafonds de lecture) sont retenus et déclenchés à la
// main ; les courts (faux IndexedDB) tournent normalement.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const timers = new Map(); // faux identifiant -> { fn, ms }
let timerIds = 0;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (!(ms >= 1000)) return realSetTimeout(fn, ms, ...args);
  const id = `retenu-${++timerIds}`;
  timers.set(id, { fn, ms });
  return id;
};
globalThis.clearTimeout = (id) => (timers.delete(id) ? undefined : realClearTimeout(id));
const delays = () => [...timers.values()].map((t) => t.ms);
const fireTimers = () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } };

const local = new Map();
globalThis.localStorage = {
  getItem: (k) => (local.has(k) ? local.get(k) : null),
  setItem: (k, v) => local.set(k, String(v)),
  removeItem: (k) => local.delete(k),
};

let online = true;
Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => online });

const { supabase } = await import("./supabaseClient.js");
const storage = await import("./storage.js");
const tasks = await import("./tasks.js");
const routines = await import("./routines.js");
const sync = await import("./sync.js");
const { setServerGate, ServerGateClosedError } = await import("./authGate.js");
const { writeMarker, copyNeverRead } = await import("./lastUser.js");

const asked = []; // tables interrogées
// Lectures des tâches retenues si `mute` : le test répond quand il veut.
let mute = false;
let pending = []; // { answer(rows), signal }
let writeError = null;
let serverTasks = [];
// Écritures retenues si `holdWrites` : chacune attend answer(erreur).
let holdWrites = false;
let heldWrites = [];
supabase.from = (table) => {
  asked.push(table);
  let signal = null;
  let write = false;
  const query = {
    abortSignal: (s) => { signal = s; return query; },
    then: (ok, ko) => {
      if (write && holdWrites) {
        return new Promise((resolve) => {
          heldWrites.push((error = null) => resolve({ data: null, error }));
        }).then(ok, ko);
      }
      if (write) return Promise.resolve({ data: null, error: writeError }).then(ok, ko);
      if (!mute || table !== "tasks") return Promise.resolve({ data: serverTasks, error: null }).then(ok, ko);
      return new Promise((resolve) => {
        pending.push({ signal, answer: (rows) => resolve({ data: rows, error: null }) });
      }).then(ok, ko);
    },
  };
  for (const name of ["select", "order", "eq", "gte", "lte", "maybeSingle"]) query[name] = () => query;
  for (const name of ["update", "delete"]) query[name] = () => { write = true; return query; };
  return query;
};

const until = async (condition) => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((ok) => realSetTimeout(ok, 1));
  assert.ok(condition(), "condition jamais atteinte");
};

// Une lecture réussie : plus aucune écriture « non relue ».
async function readOnce() {
  mute = false;
  await tasks.listTasks();
  asked.length = 0;
}

const copy = (id) => ({ id, user_id: "u1", text: `copie ${id}`, done: false });

beforeEach(() => {
  globalThis.indexedDB = fakeIndexedDB();
  asked.length = 0;
  online = true;
  mute = false;
  pending = [];
  writeError = null;
  serverTasks = [];
  holdWrites = false;
  heldWrites = [];
  timers.clear();
  local.clear();
  setServerGate(true);
});

test("offline: no read reaches the server", async () => {
  online = false;
  await assert.rejects(tasks.listTasks(), /Hors-ligne/);
  await assert.rejects(routines.fetchRoutine("2026-12-04"), /Hors-ligne/);
  await assert.rejects(routines.listRoutinesBetween("2026-11-30", "2026-12-04"), /Hors-ligne/);
  await assert.rejects(routines.listRoutines(), /Hors-ligne/);
  assert.deepEqual(asked, []);
});

test("offline: loadTasks gives the local copy, untouched", async () => {
  await storage.setCachedTasks([copy("a")]);
  online = false;
  assert.deepEqual(await sync.loadTasks(), [copy("a")]);
  assert.deepEqual(asked, []);
  assert.deepEqual(await storage.getCachedTasks(), [copy("a")]);
});

test("offline with no local copy: an empty list, as before", async () => {
  online = false;
  assert.deepEqual(await sync.loadTasks(), []);
});

test("online: the reads go to the server", async () => {
  await tasks.listTasks();
  await routines.fetchRoutine("2026-12-04");
  await routines.listRoutinesBetween("2026-11-30", "2026-12-04");
  await routines.listRoutines();
  assert.deepEqual(asked, ["tasks", "daily_routines", "daily_routines", "daily_routines"]);
});

// --- Plafond des lectures de tâches ------------------------------------------

// Lance loadTasks face à un serveur muet et rend la promesse et le plafond armé.
async function muteRead() {
  mute = true;
  const before = pending.length;
  const result = sync.loadTasks();
  await until(() => pending.length === before + 1);
  return { result, request: pending[before], cap: delays().at(-1) };
}

test("mute server: after 2 s the local copy, and the request is aborted", async () => {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
  const { result, request, cap } = await muteRead();
  assert.equal(cap, 2000);
  assert.equal(request.signal.aborted, false);
  fireTimers();
  assert.deepEqual(await result, [copy("a")]);
  assert.equal(request.signal.aborted, true);
});

test("a late answer after the fallback never touches the local copy", async () => {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
  const { result, request } = await muteRead();
  fireTimers();
  await result;
  request.answer([copy("vieux")]);
  await new Promise((ok) => realSetTimeout(ok, 20));
  assert.deepEqual(await storage.getCachedTasks(), [copy("a")]);
});

test("an answer in time is returned, cached, and the cap is cleared", async () => {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
  const { result, request } = await muteRead();
  request.answer([copy("serveur")]);
  assert.deepEqual(await result, [copy("serveur")]);
  assert.deepEqual(await storage.getCachedTasks(), [copy("serveur")]);
  assert.deepEqual(delays(), []);
});

test("no local copy: 10 s, there is nothing to fall back to", async () => {
  await readOnce();
  const { result, cap } = await muteRead();
  assert.equal(cap, 10000);
  fireTimers();
  assert.deepEqual(await result, []);
});

test("a successful write not read back yet: 10 s, then 2 s again once read", async () => {
  const writes = [
    () => tasks.setTag("a", "important", true),
    () => tasks.setFields("a", { important: true }),
    () => tasks.setReminderTime("a", "09:00"),
    () => tasks.setDone("a", true),
    () => tasks.deleteTask("a"),
  ];
  for (const write of writes) {
    await readOnce();
    await storage.setCachedTasks([copy("a")]);
    await write();
    const first = await muteRead();
    assert.equal(first.cap, 10000, String(write));
    first.request.answer([copy("a")]);
    await first.result;
    const next = await muteRead();
    assert.equal(next.cap, 2000, String(write));
    next.request.answer([copy("a")]);
    await next.result;
  }
});

test("a created task counts as a write too", async () => {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
  const realFrom = supabase.from;
  supabase.auth.getUser = async () => ({ data: { user: { id: "u1" } }, error: null });
  supabase.from = () => ({ insert: (rows) => ({ select: async () => ({ data: rows, error: null }) }) });
  try {
    await tasks.createTasksFromLines("Pain");
  } finally {
    supabase.from = realFrom;
  }
  const { result, cap } = await muteRead();
  assert.equal(cap, 10000);
  fireTimers();
  await result;
});

test("a failed write does not count: still 2 s", async () => {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
  writeError = new Error("Load failed");
  await assert.rejects(tasks.setDone("a", true));
  const { result, cap } = await muteRead();
  assert.equal(cap, 2000);
  fireTimers();
  await result;
});

test("a write made while a read is in flight stays « not read back »", async () => {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
  const early = await muteRead();
  await tasks.setDone("a", true);
  early.request.answer([copy("a")]);
  await early.result;
  const next = await muteRead();
  assert.equal(next.cap, 10000);
  fireTimers();
  await next.result;
});

test("an older read answering after a newer one is dropped", async () => {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
  const older = await muteRead();
  const newer = await muteRead();
  newer.request.answer([copy("récent")]);
  await newer.result;
  older.request.answer([copy("ancien")]);
  assert.deepEqual(await older.result, [copy("récent")]);
  assert.deepEqual(await storage.getCachedTasks(), [copy("récent")]);
});

test("an answer arriving once the gate is closed is dropped", async () => {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
  mute = true;
  const result = tasks.listTasks();
  await until(() => pending.length === 1);
  setServerGate(false);
  pending[0].answer([copy("serveur")]);
  await assert.rejects(result, ServerGateClosedError);
});

test("an answer arriving after the account changed is dropped", async () => {
  await readOnce();
  writeMarker("compte-a", "a@example.test");
  await storage.setCachedTasks([copy("a")]);
  mute = true;
  const result = tasks.listTasks();
  await until(() => pending.length === 1);
  writeMarker("compte-b", "b@example.test");
  pending[0].answer([copy("de-a")]);
  await assert.rejects(result, /dépassée/);
});

// --- Écritures en route ------------------------------------------------------

const WRITES = [
  () => tasks.setTag("a", "important", true),
  () => tasks.setFields("a", { important: true }),
  () => tasks.setReminderTime("a", "09:00"),
  () => tasks.setDone("a", true),
  () => tasks.deleteTask("a"),
];

// Lance une écriture qui reste sans réponse ; rend sa promesse et sa réponse.
async function heldWrite(write = WRITES[3]) {
  holdWrites = true;
  const before = heldWrites.length;
  const done = write();
  done.catch(() => {});
  await until(() => heldWrites.length === before + 1);
  return { done, answer: heldWrites[before] };
}

// Plafond armé par une lecture lancée maintenant (la lecture est ensuite servie).
async function capNow() {
  const { result, request, cap } = await muteRead();
  request.answer([copy("a")]);
  await result;
  return cap;
}

async function cleanCopy() {
  await readOnce();
  await storage.setCachedTasks([copy("a")]);
}

test("while a write is in flight, a read gets 10 s (the five updates and deletes)", async () => {
  for (const write of WRITES) {
    await cleanCopy();
    const held = await heldWrite(write);
    assert.equal(await capNow(), 10000, String(write));
    held.answer();
    await held.done;
  }
});

test("while a task is being created, from getUser() on, a read gets 10 s", async () => {
  await cleanCopy();
  let user;
  const realFrom = supabase.from;
  supabase.auth.getUser = () => new Promise((resolve) => { user = resolve; });
  const done = tasks.createTasksFromLines("Pain");
  await until(() => typeof user === "function");
  assert.equal(await capNow(), 10000);
  supabase.from = (table) => (table === "tasks" ? { ...realFrom(table), insert: (rows) => ({ select: async () => ({ data: rows, error: null }) }) } : realFrom(table));
  user({ data: { user: { id: "u1" } }, error: null });
  try {
    await done;
  } finally {
    supabase.from = realFrom;
  }
});

test("a write that fails leaves nothing in flight and nothing to read back", async () => {
  await cleanCopy();
  const held = await heldWrite();
  held.answer(new Error("Load failed"));
  await assert.rejects(held.done);
  assert.equal(await capNow(), 2000);
});

test("a write that succeeds: still 10 s until read back, then 2 s", async () => {
  await cleanCopy();
  const held = await heldWrite();
  held.answer();
  await held.done;
  assert.equal(await capNow(), 10000);
  assert.equal(await capNow(), 2000);
});

test("two writes, one answered: the other still counts", async () => {
  await cleanCopy();
  const first = await heldWrite(WRITES[0]);
  const second = await heldWrite(WRITES[3]);
  first.answer(new Error("Load failed"));
  await assert.rejects(first.done);
  assert.equal(await capNow(), 10000);
  second.answer(new Error("Load failed"));
  await assert.rejects(second.done);
  assert.equal(await capNow(), 2000);
});

test("a write unanswered for 10 s no longer counts, and its mark is removed", async () => {
  await cleanCopy();
  const realNow = Date.now;
  const start = realNow();
  let now = start;
  Date.now = () => now;
  let held;
  try {
    held = await heldWrite();
    now = start + 9999;
    assert.equal(await capNow(), 10000);
    now = start + 10000;
    assert.equal(await capNow(), 2000);
    // Horloge revenue en arrière : une marque seulement ignorée recompterait.
    now = start + 1;
    assert.equal(await capNow(), 2000);
  } finally {
    Date.now = realNow;
  }
  held.answer(new Error("Load failed"));
  await assert.rejects(held.done);
});

// --- Repère « tâches lues sur le serveur » -----------------------------------

const MARK_KEY = "mon-app-taches.tasksRead";
const readMark = () => JSON.parse(local.get(MARK_KEY) ?? "null");

test("a server read answered with zero rows marks the account « read, empty »", async () => {
  writeMarker("user-mark", "a@example.test");
  local.delete(MARK_KEY);
  const { result, request } = await muteRead();
  request.answer([]);
  await result;
  assert.deepEqual(readMark(), { userId: "user-mark", hasRows: false });
  assert.equal(await copyNeverRead([]), false, "zéro tâche réellement lue : textes habituels");
});

test("a server read with rows marks the account « read, with tasks »", async () => {
  writeMarker("user-mark", "a@example.test");
  const { result, request } = await muteRead();
  request.answer([copy("a")]);
  await result;
  assert.deepEqual(readMark(), { userId: "user-mark", hasRows: true });
});

test("a read that gives up, or is refused offline, writes no mark", async () => {
  writeMarker("user-mark", "a@example.test");
  await storage.setCachedTasks([]);
  local.delete(MARK_KEY);
  const { result } = await muteRead();
  fireTimers();
  assert.deepEqual(await result, []); // la copie, vide
  online = false;
  await assert.rejects(tasks.listTasks(), /Hors-ligne/);
  assert.equal(readMark(), null);
  assert.equal(await copyNeverRead([]), true);
});

test("clearLocalData (sign-out, other account) removes the mark", async () => {
  local.set(MARK_KEY, JSON.stringify({ userId: "user-mark", hasRows: true }));
  await storage.clearLocalData();
  assert.equal(readMark(), null);
});
