import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fakeIndexedDB } from "./fakeIndexedDB.js";

// Lectures sans réseau (tasks.js, routines.js). Faux Supabase : chaque requête
// lancée est notée ; le vrai réseau est coupé.
globalThis.fetch = async () => {
  throw new TypeError("network disabled in tests");
};

let online = true;
Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => online });

const { supabase } = await import("./supabaseClient.js");
const storage = await import("./storage.js");
const tasks = await import("./tasks.js");
const routines = await import("./routines.js");
const sync = await import("./sync.js");
const { setServerGate } = await import("./authGate.js");

const asked = []; // tables interrogées
supabase.from = (table) => {
  asked.push(table);
  const query = {
    then: (ok, ko) => Promise.resolve({ data: [], error: null }).then(ok, ko),
  };
  for (const name of ["select", "order", "eq", "gte", "lte", "maybeSingle", "abortSignal"]) query[name] = () => query;
  return query;
};

const copy = (id) => ({ id, user_id: "u1", text: `copie ${id}`, done: false });

beforeEach(() => {
  globalThis.indexedDB = fakeIndexedDB();
  asked.length = 0;
  online = true;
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
