import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { StoreError, createAgendaStore } from "./agendaStore.js";

// Accès à la base de la fonction « agenda ». Le client Supabase est remplacé
// par un faux qui note chaque demande (table, opération, filtres) et rend une
// réponse préparée : ces tests vérifient LA DEMANDE envoyée, pas PostgreSQL.
// Les règles elles-mêmes (droits, contraintes) sont celles de la migration
// 0008, exécutée à part sur une vraie base PostgreSQL en mémoire.
const USER_A = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const NOW = "2026-11-16T09:00:00.000Z";
const SECRET = "valeur-de-ligne-a-ne-jamais-montrer";

function fakeClient(answers = []) {
  const calls = [];
  const queue = [...answers];
  const from = (table) => {
    const call = { table, op: null, filters: [] };
    calls.push(call);
    const filter = (name) => (column, value) => { call.filters.push([name, column, value]); return builder; };
    const builder = {
      select(columns) {
        if (call.op === null) Object.assign(call, { op: "select", columns });
        else call.returning = columns;
        return builder;
      },
      insert(values) { Object.assign(call, { op: "insert", values }); return builder; },
      upsert(values, options) { Object.assign(call, { op: "upsert", values, options }); return builder; },
      update(values) { Object.assign(call, { op: "update", values }); return builder; },
      delete() { call.op = "delete"; return builder; },
      eq: filter("eq"), is: filter("is"), lt: filter("lt"), lte: filter("lte"), gt: filter("gt"),
      order(column, options) { call.order = [column, options]; return builder; },
      limit(count) { call.limit = count; return builder; },
      maybeSingle() { call.single = true; return builder; },
      then(resolve, reject) {
        const next = queue.length ? queue.shift() : { data: null, error: null };
        return (next instanceof Error ? Promise.reject(next) : Promise.resolve(next)).then(resolve, reject);
      },
    };
    return builder;
  };
  return { from, calls };
}
const scoped = [["eq", "user_id", USER_A], ["eq", "provider", "google"]];

test("states: only the fingerprint is stored, and the database sets the lifetime", async () => {
  const client = fakeClient();
  await createAgendaStore(client).insertState({ stateHash: HASH, userId: USER_A });
  assert.deepEqual(client.calls, [{ table: "calendar_oauth_states", op: "insert", filters: [], values: { state_hash: HASH, user_id: USER_A, provider: "google" } }]);
});

test("states: claiming marks the state used in ONE request, for this account, only if it was never used", async () => {
  const row = { user_id: USER_A, provider: "google", expires_at: "2026-11-16T09:10:00+00:00" };
  const client = fakeClient([{ data: [row], error: null }, { data: [], error: null }]);
  const store = createAgendaStore(client);
  assert.deepEqual(await store.claimState({ stateHash: HASH, userId: USER_A, usedAt: NOW }), row);
  assert.equal(await store.claimState({ stateHash: HASH, userId: USER_A, usedAt: NOW }), null, "déjà utilisé ou inconnu : rien");
  assert.deepEqual(client.calls[0], {
    table: "calendar_oauth_states", op: "update", values: { used_at: NOW },
    filters: [["eq", "state_hash", HASH], ...scoped, ["is", "used_at", null]], returning: "user_id, provider, expires_at",
  });
});

test("states: the hour's creations of one account are counted; old states are purged by date, never all of them", async () => {
  const client = fakeClient([{ data: [{ created_at: "2026-11-16T08:30:00+00:00" }, { created_at: "2026-11-16T08:50:00+00:00" }], error: null }]);
  const store = createAgendaStore(client);
  assert.deepEqual(await store.stateTimes(USER_A, "2026-11-16T08:00:00.000Z"), ["2026-11-16T08:30:00+00:00", "2026-11-16T08:50:00+00:00"]);
  assert.deepEqual([client.calls[0].table, client.calls[0].op, client.calls[0].columns], ["calendar_oauth_states", "select", "created_at"]);
  assert.deepEqual(client.calls[0].filters, [...scoped, ["gt", "created_at", "2026-11-16T08:00:00.000Z"]]);
  await store.purgeStates("2026-11-15T09:00:00.000Z");
  assert.deepEqual(client.calls[1], { table: "calendar_oauth_states", op: "delete", filters: [["lt", "created_at", "2026-11-15T09:00:00.000Z"]] });
  await store.deleteStates(USER_A);
  assert.deepEqual(client.calls[2], { table: "calendar_oauth_states", op: "delete", filters: scoped });
});

test("connection: read for one account; stored active, with the encrypted token and a read allowed at once", async () => {
  const row = { user_id: USER_A, status: "active" };
  const client = fakeClient([{ data: row, error: null }, { data: null, error: null }]);
  const store = createAgendaStore(client);
  assert.deepEqual(await store.loadConnection(USER_A), row);
  assert.equal(await store.loadConnection(USER_A), null);
  assert.deepEqual(client.calls[0], {
    table: "calendar_connections", op: "select", filters: scoped, single: true,
    columns: "user_id, provider, status, refresh_token_enc, key_version, granted_scopes, selected_calendars, last_read_at",
  });
  await store.saveConnection({ userId: USER_A, refreshTokenEnc: "faux.chiffre", keyVersion: 2, grantedScopes: ["a"], selectedCalendars: ["primary"] });
  assert.deepEqual(client.calls[2], {
    table: "calendar_connections", op: "upsert", filters: [], options: { onConflict: "user_id,provider" },
    values: { user_id: USER_A, provider: "google", status: "active", refresh_token_enc: "faux.chiffre", key_version: 2, granted_scopes: ["a"], selected_calendars: ["primary"], last_read_at: null },
  });
});

test("read claim: one request that only succeeds if the minute has passed (or nothing was ever read) on an active link", async () => {
  const client = fakeClient([{ data: [{ user_id: USER_A }], error: null }, { data: [], error: null }, { data: [{ user_id: USER_A }], error: null }]);
  const store = createAgendaStore(client);
  const cutoffIso = "2026-11-16T08:59:00.000Z";
  assert.equal(await store.claimRead({ userId: USER_A, lastReadAt: "2026-11-16T08:00:00+00:00", cutoffIso, nowIso: NOW }), true);
  assert.equal(await store.claimRead({ userId: USER_A, lastReadAt: "2026-11-16T08:00:00+00:00", cutoffIso, nowIso: NOW }), false, "une autre lecture est passée avant");
  assert.equal(await store.claimRead({ userId: USER_A, lastReadAt: null, cutoffIso, nowIso: NOW }), true);
  assert.deepEqual(client.calls[0], {
    table: "calendar_connections", op: "update", values: { last_read_at: NOW }, returning: "user_id",
    filters: [...scoped, ["eq", "status", "active"], ["lte", "last_read_at", cutoffIso]],
  });
  assert.deepEqual(client.calls[2].filters, [...scoped, ["eq", "status", "active"], ["is", "last_read_at", null]]);
});

test("connection: « needs_reconnect » erases the token; choice, new key and deletion touch this account only", async () => {
  const client = fakeClient();
  const store = createAgendaStore(client);
  await store.markNeedsReconnect(USER_A);
  await store.saveSelection(USER_A, ["primary", "sport"]);
  await store.saveToken({ userId: USER_A, previousKeyVersion: 1, refreshTokenEnc: "nouveau.chiffre", keyVersion: 2 });
  await store.deleteConnection(USER_A);
  assert.deepEqual(client.calls, [
    { table: "calendar_connections", op: "update", values: { status: "needs_reconnect", refresh_token_enc: null }, filters: [...scoped, ["eq", "status", "active"]] },
    { table: "calendar_connections", op: "update", values: { selected_calendars: ["primary", "sport"] }, filters: scoped },
    { table: "calendar_connections", op: "update", values: { refresh_token_enc: "nouveau.chiffre", key_version: 2 }, filters: [...scoped, ["eq", "status", "active"], ["eq", "key_version", 1]] },
    { table: "calendar_connections", op: "delete", filters: scoped },
  ]);
});

test("every request about an account is limited to that account, and only the two agenda tables are used", async () => {
  const client = fakeClient(Array.from({ length: 12 }, () => ({ data: [], error: null })));
  const store = createAgendaStore(client);
  await store.stateTimes(USER_A, NOW);
  await store.insertState({ stateHash: HASH, userId: USER_A });
  await store.claimState({ stateHash: HASH, userId: USER_A, usedAt: NOW });
  await store.loadConnection(USER_A);
  await store.saveConnection({ userId: USER_A, refreshTokenEnc: "x.y", keyVersion: 1, grantedScopes: [], selectedCalendars: [] });
  await store.claimRead({ userId: USER_A, lastReadAt: null, cutoffIso: NOW, nowIso: NOW });
  await store.markNeedsReconnect(USER_A);
  await store.saveSelection(USER_A, []);
  await store.saveToken({ userId: USER_A, previousKeyVersion: 1, refreshTokenEnc: "x.y", keyVersion: 2 });
  await store.deleteConnection(USER_A);
  await store.deleteStates(USER_A);
  assert.equal(client.calls.length, 11);
  for (const call of client.calls) {
    assert.ok(["calendar_connections", "calendar_oauth_states"].includes(call.table), call.table);
    const byFilter = call.filters.some(([name, column, value]) => name === "eq" && column === "user_id" && value === USER_A);
    assert.ok(byFilter || call.values?.user_id === USER_A, `${call.op} ${call.table} sans limite au compte`);
    if (call.op !== "insert" && call.op !== "upsert") assert.ok(call.filters.some(([, column, value]) => column === "provider" && value === "google"), `${call.op} ${call.table} sans fournisseur`);
  }
  // Seule la purge par date porte sur tous les comptes, et elle est filtrée.
  await store.purgeStates(NOW);
  assert.equal(client.calls.at(-1).filters.length, 1);
});

test("a database failure becomes a short error: the operation and a code, never the text of the database", async () => {
  const detail = { code: "23514", message: `new row violates check constraint (${SECRET})`, details: `Failing row contains (${SECRET})`, hint: SECRET };
  const client = fakeClient([{ data: null, error: detail }, new TypeError(`réseau coupé vers ${SECRET}`), { data: null, error: { code: `x ${SECRET}` } }, undefined]);
  const store = createAgendaStore(client);
  const caught = [];
  for (const attempt of [() => store.saveSelection(USER_A, []), () => store.loadConnection(USER_A), () => store.deleteStates(USER_A)]) {
    await assert.rejects(attempt(), (err) => caught.push(err) > 0 && err instanceof StoreError && err.kind === "store");
  }
  assert.deepEqual(caught.map((err) => [err.operation, err.code]), [["save_selection", "23514"], ["load_connection", null], ["delete_states", null]]);
  for (const err of caught) {
    assert.ok(!`${err.message} ${err.stack} ${JSON.stringify(err)} ${String(err.cause)}`.includes(SECRET));
    assert.match(err.operation, /^[a-z_]{1,40}$/);
  }
});

test("the store builds requests and nothing else: no key, no address, no log", () => {
  const source = readFileSync(new URL("./agendaStore.js", import.meta.url), "utf8").split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
  assert.doesNotMatch(source, /console\.|https?:|\.rpc\(|\.or\(/);
  assert.deepEqual([...new Set(source.match(/"calendar_[a-z_]+"/g))].sort(), ['"calendar_connections"', '"calendar_oauth_states"']);
});
