import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  ALLOWED_REQUEST_HEADERS, ConfigError, MAX_BODY_BYTES, createAgendaHandler, readConfig, readSession,
} from "./agendaHandler.js";
import { GOOGLE_AUTH_URL, GOOGLE_CALENDAR_API, GOOGLE_REVOKE_URL, GOOGLE_TOKEN_URL, createGoogleProvider } from "./googleProvider.js";
import { decryptToken, importKeyring } from "./tokenCrypto.js";
import { PRIMARY_ID, PRIMARY_LABEL, SCOPE_EVENTS, SCOPE_LIST, dayWindow } from "./agendaServerLogic.js";
import { createFakeAgenda } from "../../../scripts/bench/fakeAgenda.js";

// La fonction « agenda » entière, sauf index.ts : vraies règles, vrai
// chiffrement, vrai fournisseur Google, mais un FAUX Google (fetch fourni), une
// FAUSSE base en mémoire et une fausse vérification de session. Rien ne part
// sur le réseau. Jetons, clés, secrets, titres et adresses sont inventés.
const APP = "https://app.example.test";
const REDIRECT = `${APP}/mon-app/agenda-retour.html`;
const FUNCTION_URL = "https://projet.example.test/functions/v1/agenda";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const SESSION_A = "fausse-session-a";
const SESSION_B = "fausse-session-b";
const PUBLIC_KEY = "sb_publishable_fausse-cle-du-test";
const CLIENT_ID = "faux-client.apps.example.test";
const CLIENT_SECRET = "faux-secret-client";
const REFRESH = "faux-jeton-de-reconnexion";
const ACCESS = "faux-jeton-acces";
const CODE = "faux-code-google";
const DB_SECRET = "detail-de-base-a-ne-jamais-montrer";
const SPORT = "sport@group.calendar.example.test";
const OWNER_ADDRESS = "personne@example.test";
const DAY = "2026-11-16";
const NEXT_DAY = "2026-11-17";
const ZONE = "Europe/Paris";
const fakeKey = (byte) => Buffer.alloc(32, byte).toString("base64");
const KEY_1 = fakeKey(0x11);
const KEY_2 = fakeKey(0x22);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

let nowMs = 0;
const now = () => new Date(nowMs);
const iso = (ms = nowMs) => new Date(ms).toISOString();
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function fakeAuth() {
  const calls = [];
  const sessions = new Map([[SESSION_A, USER_A], [SESSION_B, USER_B]]);
  const claims = (userId) => ({ sub: userId, role: "authenticated", aud: "authenticated", is_anonymous: false, exp: Math.floor(nowMs / 1000) + 3600 });
  const auth = {
    calls, sessions, claims, mode: "online", custom: new Map(),
    async getClaims(token) {
      calls.push(token);
      if (auth.mode === "throw") throw new TypeError("réseau coupé");
      if (auth.mode === "down") return { data: null, error: { name: "AuthRetryableFetchError", status: 503, message: "service indisponible" } };
      if (auth.custom.has(token)) return { data: { claims: auth.custom.get(token), header: {}, signature: new Uint8Array() }, error: null };
      const userId = sessions.get(token);
      if (!userId) return { data: null, error: { name: "AuthInvalidJwtError", status: 400, message: "Invalid JWT structure" } };
      return { data: { claims: claims(userId), header: {}, signature: new Uint8Array() }, error: null };
    },
  };
  return auth;
}

// Fausse base : mêmes règles que les demandes de agendaStore.js et que les
// contraintes de la migration 0008 qui comptent ici.
function fakeStore() {
  const states = [];
  const connections = new Map();
  const calls = [];
  const failing = new Set();
  const step = (name) => {
    calls.push(name);
    if (failing.has(name)) throw Object.assign(new Error(`panne de base : ${DB_SECRET}`), { kind: "store", operation: name });
  };
  const checkRow = (row) => {
    assert.equal(row.status === "active", row.refresh_token_enc !== null, "contrainte token_matches_status");
    assert.ok(row.refresh_token_enc === null || row.refresh_token_enc.length <= 4096, "contrainte token_length");
    assert.ok(row.selected_calendars.length <= 50 && row.granted_scopes.length <= 10, "contrainte sizes");
  };
  return {
    states, connections, calls, failing,
    async purgeStates(beforeIso) {
      step("purgeStates");
      for (let i = states.length - 1; i >= 0; i--) if (Date.parse(states[i].created_at) < Date.parse(beforeIso)) states.splice(i, 1);
    },
    async stateTimes(userId, sinceIso) {
      step("stateTimes");
      return states.filter((s) => s.user_id === userId && Date.parse(s.created_at) > Date.parse(sinceIso)).map((s) => s.created_at);
    },
    async insertState({ stateHash, userId }) {
      step("insertState");
      assert.match(stateHash, /^[0-9a-f]{64}$/, "contrainte calendar_oauth_states_hash");
      states.push({ state_hash: stateHash, user_id: userId, provider: "google", created_at: iso(), expires_at: iso(nowMs + 10 * MINUTE), used_at: null });
    },
    async claimState({ stateHash, userId, usedAt }) {
      step("claimState");
      const row = states.find((s) => s.state_hash === stateHash && s.user_id === userId && s.used_at === null);
      if (!row) return null;
      row.used_at = usedAt;
      return { user_id: row.user_id, provider: row.provider, expires_at: row.expires_at };
    },
    async loadConnection(userId) {
      step("loadConnection");
      const row = connections.get(userId);
      return row ? structuredClone(row) : null;
    },
    async saveConnection({ userId, refreshTokenEnc, keyVersion, grantedScopes, selectedCalendars }) {
      step("saveConnection");
      const row = { user_id: userId, provider: "google", status: "active", refresh_token_enc: refreshTokenEnc, key_version: keyVersion, granted_scopes: grantedScopes, selected_calendars: selectedCalendars, last_read_at: null };
      checkRow(row);
      connections.set(userId, row);
    },
    async claimRead({ userId, lastReadAt, cutoffIso, nowIso }) {
      step("claimRead");
      const row = connections.get(userId);
      if (!row || row.status !== "active") return false;
      const free = lastReadAt === null ? row.last_read_at === null : row.last_read_at !== null && Date.parse(row.last_read_at) <= Date.parse(cutoffIso);
      if (!free) return false;
      row.last_read_at = nowIso;
      return true;
    },
    async markNeedsReconnect(userId) {
      step("markNeedsReconnect");
      const row = connections.get(userId);
      if (row && row.status === "active") Object.assign(row, { status: "needs_reconnect", refresh_token_enc: null });
    },
    async saveSelection(userId, selected) {
      step("saveSelection");
      const row = connections.get(userId);
      if (!row) return;
      row.selected_calendars = [...selected];
      checkRow(row);
    },
    async saveToken({ userId, previousKeyVersion, refreshTokenEnc, keyVersion }) {
      step("saveToken");
      const row = connections.get(userId);
      if (!row || row.status !== "active" || row.key_version !== previousKeyVersion) return;
      Object.assign(row, { refresh_token_enc: refreshTokenEnc, key_version: keyVersion });
      checkRow(row);
    },
    async deleteConnection(userId) {
      step("deleteConnection");
      connections.delete(userId);
    },
    async deleteStates(userId) {
      step("deleteStates");
      for (let i = states.length - 1; i >= 0; i--) if (states[i].user_id === userId) states.splice(i, 1);
    },
  };
}

// Faux Google : adresse du jeton, liste des agendas, événements, révocation.
function fakeGoogle() {
  const requests = [];
  const net = {
    requests,
    scope: `${SCOPE_LIST} ${SCOPE_EVENTS}`,
    refreshToken: REFRESH,
    dead: false,      // jeton de reconnexion refusé (invalid_grant)
    token: null,      // { status, body } : réponse forcée de l'adresse du jeton
    api: null,        // { status, body } : réponse forcée de l'API agenda
    hang: false,      // aucune réponse
    delay: 0,         // millisecondes avant chaque réponse
    revoke: 200,     // code HTTP de la révocation, ou "throw"
    calendars: [{ id: OWNER_ADDRESS, summary: OWNER_ADDRESS, primary: true }, { id: SPORT, summary: "Sport" }],
    events: new Map([[PRIMARY_ID, []], [SPORT, []]]),
    of: (base) => requests.filter((r) => r.base === base),
    eventReads: () => requests.filter((r) => r.base.endsWith("/events")),
  };
  const reply = (status, body) => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
  net.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const base = `${u.origin}${u.pathname}`;
    const form = typeof init.body === "string" ? Object.fromEntries(new URLSearchParams(init.body)) : null;
    requests.push({ url: String(url), base, query: Object.fromEntries(u.searchParams), method: init.method ?? "GET", headers: init.headers ?? {}, form });
    if (net.hang) return new Promise(() => {});
    if (net.delay > 0) await new Promise((ok) => setTimeout(ok, net.delay));
    if (base === GOOGLE_TOKEN_URL) {
      if (net.token) return reply(net.token.status, net.token.body);
      if (form.grant_type === "authorization_code") {
        if (form.code !== CODE) return reply(400, { error: "invalid_grant" });
        return reply(200, { access_token: ACCESS, refresh_token: net.refreshToken, scope: net.scope, expires_in: 3599, token_type: "Bearer" });
      }
      if (net.dead || form.refresh_token !== net.refreshToken) return reply(400, { error: "invalid_grant" });
      return reply(200, { access_token: ACCESS, scope: net.scope, expires_in: 3599, token_type: "Bearer" });
    }
    if (base === GOOGLE_REVOKE_URL) {
      if (net.revoke === "throw") throw new TypeError("réseau coupé");
      return reply(net.revoke, net.revoke === 200 ? {} : { error: "invalid_token" });
    }
    if (base.startsWith(GOOGLE_CALENDAR_API)) {
      if (net.api) return reply(net.api.status, net.api.body);
      if (u.pathname.endsWith("/users/me/calendarList")) return reply(200, { items: net.calendars });
      const match = u.pathname.match(/\/calendars\/([^/]+)\/events$/);
      const entry = match ? net.events.get(decodeURIComponent(match[1])) : undefined;
      if (match && entry === undefined) return reply(404, { error: { errors: [{ reason: "notFound" }] } });
      if (match) return Array.isArray(entry) ? reply(200, { items: entry }) : reply(entry.status, entry.body);
    }
    throw new Error("faux Google : demande inattendue");
  };
  return net;
}

async function setup({ keys = { 1: KEY_1 }, store = fakeStore(), budgetMs, at = "2026-11-16T09:00:00.000Z" } = {}) {
  nowMs = Date.parse(at);
  const auth = fakeAuth();
  const google = fakeGoogle();
  const logs = [];
  const outputs = [];
  const keyring = await importKeyring(keys);
  const provider = createGoogleProvider({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT, fetchFn: google.fetch, ...(budgetMs ? { budgetMs } : {}) });
  const handle = createAgendaHandler({ appOrigin: APP, getClaims: auth.getClaims, store, provider, keyring, now, log: (line) => logs.push(line) });
  async function call(body, { session = SESSION_A, origin = APP, method = "POST", headers = {}, raw } = {}) {
    const request = new Request(FUNCTION_URL, {
      method,
      headers: { ...(origin ? { origin } : {}), ...(session ? { authorization: `Bearer ${session}` } : {}), "content-type": "application/json", ...headers },
      ...(method === "POST" ? { body: raw ?? JSON.stringify(body) } : {}),
    });
    const response = await handle(request);
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* corps vide */ }
    const out = { status: response.status, json, text, headers: Object.fromEntries(response.headers) };
    outputs.push(out);
    return out;
  }
  const read = (options) => call({ action: "events", localDate: DAY, timeZone: ZONE }, options);
  // « Lier » jusqu'au bout : start, passage (imaginé) chez Google, finish.
  async function link(options) {
    const start = await call({ action: "start" }, options);
    const state = new URL(start.json.url).searchParams.get("state");
    return { start, state, finish: await call({ action: "finish", code: CODE, state }, options) };
  }
  const row = (userId = USER_A) => store.connections.get(userId) ?? null;
  const storedToken = (userId = USER_A) => decryptToken(keyring, row(userId).refresh_token_enc, row(userId).key_version, { userId });
  return { auth, store, google, logs, outputs, keyring, handle, call, read, link, row, storedToken };
}

const event = (id, summary, start, end, extra = {}) => ({ id, summary, start: { dateTime: `${start}:00+01:00` }, end: { dateTime: `${end}:00+01:00` }, ...extra });
const answer = (res) => [res.status, res.json];

// --- CORS, méthode, session, corps ----------------------------------------------

test("CORS: the preflight from the app is accepted, without touching the session, the database or Google", async () => {
  const t = await setup();
  const res = await t.call(null, { method: "OPTIONS", session: null });
  assert.equal(res.status, 204);
  assert.equal(res.headers["access-control-allow-origin"], APP);
  assert.equal(res.headers["access-control-allow-methods"], "POST, OPTIONS");
  assert.equal(res.headers["access-control-allow-headers"], ALLOWED_REQUEST_HEADERS);
  for (const sent of ["authorization", "apikey", "content-type", "x-client-info"]) assert.ok(ALLOWED_REQUEST_HEADERS.split(", ").includes(sent), sent);
  assert.match(res.headers.vary, /Origin/);
  assert.deepEqual([t.auth.calls.length, t.store.calls.length, t.google.requests.length, t.logs.length], [0, 0, 0, 0]);
});

test("CORS: another site is refused before anything else, and gets no permission header", async () => {
  const t = await setup();
  for (const origin of ["https://ailleurs.example.test", `${APP}.example.test`, "http://app.example.test", `${APP}:8443`, "null"]) {
    for (const method of ["OPTIONS", "POST"]) {
      const res = await t.call({ action: "status" }, { origin, method });
      assert.deepEqual([res.status, res.headers["access-control-allow-origin"]], [403, undefined], `${method} ${origin}`);
      assert.match(res.headers.vary, /Origin/);
      if (method === "POST") assert.deepEqual(res.json, { error: "forbidden_origin" });
    }
  }
  assert.deepEqual([t.auth.calls.length, t.store.calls.length, t.google.requests.length], [0, 0, 0]);
});

test("CORS: every answer to the app names the app only, lets it read Retry-After, and is never kept in a cache", async () => {
  const t = await setup();
  for (const res of [await t.call({ action: "status" }), await t.call({ action: "status" }, { session: null }), await t.call({ action: "inconnue" })]) {
    assert.equal(res.headers["access-control-allow-origin"], APP);
    assert.match(res.headers["access-control-expose-headers"], /Retry-After/);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.match(res.headers["content-type"], /^application\/json/);
    assert.notEqual(res.headers["access-control-allow-origin"], "*");
    assert.equal(res.headers["access-control-allow-credentials"], undefined);
  }
});

test("a call without an Origin header (not a browser) is answered, with no permission header", async () => {
  const t = await setup();
  const res = await t.call({ action: "status" }, { origin: null });
  assert.deepEqual([res.status, res.json, res.headers["access-control-allow-origin"]], [200, { linked: false }, undefined]);
});

test("only POST is served", async () => {
  const t = await setup();
  for (const method of ["GET", "PUT", "DELETE"]) {
    const res = await t.call(null, { method });
    assert.deepEqual([res.status, res.json, res.headers.allow], [405, { error: "method_not_allowed" }, "POST, OPTIONS"]);
  }
  assert.deepEqual([t.auth.calls.length, t.store.calls.length], [0, 0]);
});

test("session: no token, the public key alone or a made-up token are refused (401), and nothing is read", async () => {
  const t = await setup();
  assert.deepEqual(answer(await t.call({ action: "status" }, { session: null })), [401, { error: "unauthorized" }]);
  assert.equal(t.auth.calls.length, 0, "sans jeton, la vérification n'est même pas demandée");
  assert.deepEqual(answer(await t.call({ action: "status" }, { session: PUBLIC_KEY, headers: { apikey: PUBLIC_KEY } })), [401, { error: "unauthorized" }]);
  assert.deepEqual(answer(await t.call({ action: "status" }, { session: "un.faux.jeton" })), [401, { error: "unauthorized" }]);
  for (const header of ["Basic abc", "Bearer", `Bearer ${SESSION_A} ${SESSION_A}`, `Bearer ${"x".repeat(9000)}`]) {
    assert.equal((await t.call({ action: "status" }, { session: null, headers: { authorization: header } })).status, 401, header.slice(0, 30));
  }
  assert.ok(t.auth.calls.every((token) => token.length < 9000), "un jeton démesuré n'est même pas donné à vérifier");
  assert.deepEqual([t.store.calls.length, t.google.requests.length], [0, 0]);
});

test("session: verified claims that are not those of a signed-in person are refused", () => {
  const good = { sub: USER_A, role: "authenticated", aud: "authenticated", is_anonymous: false, exp: Math.floor(Date.parse("2026-11-16T10:00:00Z") / 1000) };
  const at = new Date("2026-11-16T09:00:00Z");
  const session = (claims) => readSession({ data: { claims }, error: null }, at);
  assert.deepEqual(session(good), { userId: USER_A });
  assert.deepEqual(session({ ...good, aud: ["authenticated"] }), { userId: USER_A });
  const refused = [
    { ...good, role: "anon" }, { ...good, role: "service_role" }, { ...good, aud: "anon" }, { ...good, aud: [] },
    { ...good, sub: undefined }, { ...good, sub: "pas-un-identifiant" }, { ...good, sub: "ABCDEF12-1111-4111-8111-111111111111" }, { ...good, sub: ` ${USER_A}` },
    { ...good, is_anonymous: true }, { ...good, exp: Math.floor(at.getTime() / 1000) - 1 }, { ...good, exp: "demain" }, { ...good, exp: undefined },
    null, "texte", [],
  ];
  for (const claims of refused) assert.deepEqual(session(claims), { problem: "unauthorized" }, JSON.stringify(claims));
  for (const result of [null, undefined, {}, { data: null, error: null }, { data: {}, error: null }]) assert.deepEqual(readSession(result, at), { problem: "unauthorized" });
  // Une erreur l'emporte toujours, même si des informations l'accompagnent.
  assert.deepEqual(readSession({ data: { claims: good }, error: { name: "AuthInvalidJwtError", status: 400 } }, at), { problem: "unauthorized" });
  assert.deepEqual(readSession({ data: null, error: { name: "AuthRetryableFetchError", status: 0 } }, at), { problem: "auth_unavailable" });
  assert.deepEqual(readSession({ data: null, error: { name: "AuthApiError", status: 503 } }, at), { problem: "auth_unavailable" });
});

test("session: the claims are checked by the function itself, whatever the gateway let through", async () => {
  const t = await setup();
  t.auth.custom.set("jeton-role-anon", { ...t.auth.claims(USER_A), role: "anon" });
  t.auth.custom.set("jeton-anonyme", { ...t.auth.claims(USER_A), is_anonymous: true });
  for (const session of ["jeton-role-anon", "jeton-anonyme"]) assert.deepEqual(answer(await t.call({ action: "status" }, { session })), [401, { error: "unauthorized" }]);
  assert.equal(t.store.calls.length, 0);
});

test("session: when the check itself cannot be done, the answer is 503, never 401 and never a pass", async () => {
  const t = await setup();
  for (const mode of ["down", "throw"]) {
    t.auth.mode = mode;
    assert.deepEqual(answer(await t.call({ action: "status" })), [503, { error: "auth_unavailable" }], mode);
  }
  assert.equal(t.store.calls.length, 0);
});

test("body: unreadable, oversized or shapeless bodies and unknown actions are refused", async () => {
  const t = await setup();
  assert.deepEqual(answer(await t.call(null, { raw: "{pas du json" })), [400, { error: "bad_request" }]);
  assert.deepEqual(answer(await t.call(null, { raw: "" })), [400, { error: "bad_request" }]);
  assert.deepEqual(answer(await t.call(null, { raw: JSON.stringify({ action: "status", pad: "x".repeat(MAX_BODY_BYTES) }) })), [400, { error: "bad_request" }]);
  // Un corps annoncé trop long est refusé sans être lu.
  assert.deepEqual(answer(await t.call({ action: "status" }, { headers: { "content-length": String(MAX_BODY_BYTES + 1) } })), [400, { error: "bad_request" }]);
  for (const body of [[], "status", 12, null, {}, { action: 5 }, { action: "tout-effacer" }, { action: "constructor" }, { action: "__proto__" }]) {
    assert.deepEqual(answer(await t.call(body)), [400, { error: "bad_action" }], JSON.stringify(body));
  }
  assert.deepEqual([t.store.calls.length, t.google.requests.length], [0, 0]);
});

// --- start ---------------------------------------------------------------------

test("start: a consent link with a fresh state; the database only holds its fingerprint", async () => {
  const t = await setup();
  const res = await t.call({ action: "start" });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json), ["url"]);
  const url = new URL(res.json.url);
  assert.equal(`${url.origin}${url.pathname}`, GOOGLE_AUTH_URL);
  const state = url.searchParams.get("state");
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
  assert.ok(!res.text.includes(CLIENT_SECRET));
  assert.deepEqual(t.store.states.map((s) => [s.state_hash, s.user_id, s.used_at]), [[sha256(state), USER_A, null]]);
  assert.ok(!JSON.stringify(t.store.states).includes(state), "le state lui-même n'est jamais rangé");
  assert.equal(t.google.requests.length, 0, "construire le lien n'appelle pas Google");
  const other = new URL((await t.call({ action: "start" })).json.url).searchParams.get("state");
  assert.notEqual(other, state);
});

test("start: states older than a day are purged; a failing purge does not block linking", async () => {
  const t = await setup();
  await t.call({ action: "start" });
  nowMs += 25 * HOUR;
  await t.call({ action: "start" });
  assert.equal(t.store.states.length, 1, "le state de la veille a été effacé");
  t.store.failing.add("purgeStates");
  assert.equal((await t.call({ action: "start" })).status, 200);
});

test("start: 5 links per hour and per account, then 429 with Retry-After in seconds", async () => {
  const t = await setup();
  for (let i = 0; i < 5; i++) {
    assert.equal((await t.call({ action: "start" })).status, 200, `liaison ${i + 1}`);
    nowMs += MINUTE;
  }
  const refused = await t.call({ action: "start" });
  // La première date de 5 minutes : elle sort de l'heure dans 55 minutes.
  assert.deepEqual([refused.status, refused.json, refused.headers["retry-after"]], [429, { error: "too_many_requests" }, String(55 * 60)]);
  assert.match(refused.headers["access-control-expose-headers"], /Retry-After/);
  assert.equal(t.store.states.length, 5, "un refus ne crée pas de state");
  assert.equal((await t.call({ action: "start" }, { session: SESSION_B })).status, 200, "la limite est par compte");
  nowMs += 55 * MINUTE - 1000;
  assert.equal((await t.call({ action: "start" })).status, 429);
  nowMs += 1000;
  assert.equal((await t.call({ action: "start" })).status, 200);
});

// --- finish --------------------------------------------------------------------

test("finish: full consent links the account; the token is stored encrypted, bound to the account", async () => {
  const t = await setup();
  const { finish } = await t.link();
  assert.deepEqual(answer(finish), [200, { linked: true, status: "active", calendarList: true }]);
  const row = t.row();
  assert.deepEqual([row.status, row.key_version, row.granted_scopes, row.selected_calendars, row.last_read_at], ["active", 1, [SCOPE_LIST, SCOPE_EVENTS], [PRIMARY_ID], null]);
  assert.ok(!JSON.stringify(row).includes(REFRESH), "le jeton n'est jamais rangé en clair");
  assert.equal(await t.storedToken(), REFRESH);
  await assert.rejects(decryptToken(t.keyring, row.refresh_token_enc, 1, { userId: USER_B }), "illisible pour un autre compte");
  const [exchange] = t.google.of(GOOGLE_TOKEN_URL);
  assert.deepEqual([exchange.form.grant_type, exchange.form.code, exchange.form.redirect_uri], ["authorization_code", CODE, REDIRECT]);
  assert.equal(t.google.of(`${GOOGLE_CALENDAR_API}/users/me/calendarList`).length, 0, "lier ne lit pas la liste des agendas");
});

test("finish: a state works once; the second attempt is refused without calling Google", async () => {
  const t = await setup();
  const { state } = await t.link();
  const before = t.google.requests.length;
  assert.deepEqual(answer(await t.call({ action: "finish", code: CODE, state })), [400, { error: "bad_state" }]);
  assert.equal(t.google.requests.length, before);
});

test("finish: malformed, unknown, expired and foreign states are refused; a foreign attempt does not burn the state", async () => {
  const t = await setup();
  const state = new URL((await t.call({ action: "start" })).json.url).searchParams.get("state");
  for (const bad of [undefined, null, "", "abc", 12, ["a"], `${state}x`, state.slice(1)]) {
    assert.deepEqual(answer(await t.call({ action: "finish", code: CODE, state: bad })), [400, { error: "bad_state" }], String(bad));
  }
  assert.ok(!t.store.calls.includes("claimState"), "une valeur mal formée n'est même pas cherchée");
  assert.deepEqual(answer(await t.call({ action: "finish", code: CODE, state: "A".repeat(43) })), [400, { error: "bad_state" }]);
  assert.deepEqual(answer(await t.call({ action: "finish", code: CODE, state }, { session: SESSION_B })), [400, { error: "bad_state" }]);
  assert.equal(t.row(USER_B), null);
  assert.equal(t.google.requests.length, 0);
  assert.deepEqual(answer(await t.call({ action: "finish", code: CODE, state })), [200, { linked: true, status: "active", calendarList: true }]);

  const late = new URL((await t.call({ action: "start" }, { session: SESSION_B })).json.url).searchParams.get("state");
  nowMs += 10 * MINUTE;
  const requests = t.google.requests.length;
  assert.deepEqual(answer(await t.call({ action: "finish", code: CODE, state: late }, { session: SESSION_B })), [400, { error: "state_expired" }]);
  assert.deepEqual([t.row(USER_B), t.google.requests.length], [null, requests]);
});

test("finish: a missing or refused code is « bad_code »; a malformed one does not even use up the state", async () => {
  const t = await setup();
  const state = new URL((await t.call({ action: "start" })).json.url).searchParams.get("state");
  for (const bad of [undefined, "", 12, "x".repeat(2049)]) {
    assert.deepEqual(answer(await t.call({ action: "finish", code: bad, state })), [400, { error: "bad_code" }], String(bad));
  }
  assert.equal(t.store.states[0].used_at, null);
  assert.deepEqual(answer(await t.call({ action: "finish", code: "code-que-google-refuse", state })), [400, { error: "bad_code" }]);
  assert.equal(t.row(), null);
});

test("finish: events right refused — nothing is linked, and the token just received is revoked at Google", async () => {
  const t = await setup();
  t.google.scope = SCOPE_LIST;
  const { finish } = await t.link();
  assert.deepEqual(answer(finish), [400, { error: "events_scope_refused" }]);
  assert.equal(t.row(), null);
  const [revocation] = t.google.of(GOOGLE_REVOKE_URL);
  assert.equal(revocation.form.token, REFRESH);
  // Une révocation en panne ne change pas la réponse.
  t.google.revoke = "throw";
  assert.deepEqual(answer((await t.link()).finish), [400, { error: "events_scope_refused" }]);
});

test("finish: calendar list refused — linked to the main agenda only", async () => {
  const t = await setup();
  t.google.scope = SCOPE_EVENTS;
  assert.deepEqual(answer((await t.link()).finish), [200, { linked: true, status: "active", calendarList: false }]);
  assert.deepEqual([t.row().granted_scopes, t.row().selected_calendars], [[SCOPE_EVENTS], [PRIMARY_ID]]);
});

test("finish: reconnecting keeps the choice and allows a read at once; without the list right, only the main agenda stays", async () => {
  const t = await setup();
  await t.link();
  await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] });
  assert.equal((await t.read()).status, 200);
  t.google.dead = true;
  nowMs += 2 * MINUTE;
  assert.deepEqual((await t.read()).json, { linked: true, status: "needs_reconnect" });
  t.google.dead = false;
  assert.equal((await t.link()).finish.status, 200);
  assert.deepEqual([t.row().status, t.row().selected_calendars, t.row().last_read_at], ["active", [PRIMARY_ID, SPORT], null]);
  assert.equal((await t.read()).status, 200, "la lecture qui suit la reconnexion n'est pas refusée par la limite");

  t.google.scope = SCOPE_EVENTS;
  await t.link();
  assert.deepEqual(t.row().selected_calendars, [PRIMARY_ID]);
});

test("finish: Google down or silent — 503, nothing linked", async () => {
  const t = await setup({ budgetMs: 30 });
  t.google.token = { status: 500, body: "panne" };
  assert.deepEqual(answer((await t.link()).finish), [503, { error: "google_unavailable" }]);
  t.google.token = null;
  t.google.hang = true;
  assert.deepEqual(answer((await t.link()).finish), [503, { error: "google_unavailable" }]);
  assert.equal(t.row(), null);
});

test("finish: wrong client settings at Google are our failure (500), not the person's", async () => {
  const t = await setup();
  t.google.token = { status: 401, body: { error: "invalid_client" } };
  assert.deepEqual(answer((await t.link()).finish), [500, { error: "server_error" }]);
  assert.equal(t.row(), null);
});

test("finish: if the database refuses to store the link, the token is revoked and never shown", async () => {
  const t = await setup();
  t.store.failing.add("saveConnection");
  const { finish } = await t.link();
  assert.deepEqual(answer(finish), [500, { error: "server_error" }]);
  assert.equal(t.google.of(GOOGLE_REVOKE_URL)[0].form.token, REFRESH);
  assert.equal(t.row(), null);
});

// --- status : la base seule, jamais Google ----------------------------------------

test("status: not linked, without calling Google", async () => {
  const t = await setup();
  assert.deepEqual(answer(await t.call({ action: "status" })), [200, { linked: false }]);
  assert.equal(t.google.requests.length, 0);
});

test("status: reads the database only — linked, the list right, the chosen calendars — and makes 0 requests to Google", async () => {
  const t = await setup();
  await t.link();
  await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] });
  const before = t.google.requests.length;
  const res = await t.call({ action: "status" });
  assert.deepEqual(answer(res), [200, { linked: true, status: "active", calendarList: true, selected: [PRIMARY_ID, SPORT] }]);
  assert.equal(t.google.requests.length - before, 0, "status a fait des demandes à Google");
  assert.ok(!res.text.includes(OWNER_ADDRESS));
});

test("status: Google down, silent or refusing changes nothing — 200 from the database, 0 requests", async () => {
  const t = await setup({ budgetMs: 30 });
  await t.link();
  const linked = [200, { linked: true, status: "active", calendarList: true, selected: [PRIMARY_ID] }];
  const before = t.google.requests.length;
  for (const breakGoogle of [(g) => { g.api = { status: 503, body: "panne" }; }, (g) => { g.token = { status: 500, body: "panne" }; }, (g) => { g.dead = true; }, (g) => { g.hang = true; }]) {
    breakGoogle(t.google);
    assert.deepEqual(answer(await t.call({ action: "status" })), linked);
  }
  assert.equal(t.google.requests.length - before, 0);
  assert.deepEqual([t.row().status, await t.storedToken()], ["active", REFRESH]);
});

test("status: « needs_reconnect » comes from the database (written by a failed read); the choice is kept", async () => {
  const t = await setup();
  await t.link();
  await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] });
  t.google.dead = true;
  assert.deepEqual((await t.read()).json, { linked: true, status: "needs_reconnect" });
  const before = t.google.requests.length;
  assert.deepEqual(answer(await t.call({ action: "status" })), [200, { linked: true, status: "needs_reconnect", calendarList: true, selected: [PRIMARY_ID, SPORT] }]);
  assert.equal(t.google.requests.length - before, 0);
});

test("status: without the list right, the main agenda alone, 0 requests", async () => {
  const t = await setup();
  t.google.scope = SCOPE_EVENTS;
  await t.link();
  const before = t.google.requests.length;
  assert.deepEqual((await t.call({ action: "status" })).json, { linked: true, status: "active", calendarList: false, selected: [PRIMARY_ID] });
  assert.equal(t.google.requests.length - before, 0);
});

test("status: a database failure is a server failure (500), never a Google one", async () => {
  const t = await setup();
  await t.link();
  t.store.failing.add("loadConnection");
  assert.deepEqual(answer(await t.call({ action: "status" })), [500, { error: "server_error" }]);
});

// --- calendars : l'écran « Choix des agendas » ------------------------------------
// Sans `selected` : la liste, lue chez Google (noms compris). Avec : le choix enregistré.

test("calendars, list: read live at Google; the main one is called « primary », its address never goes out", async () => {
  const t = await setup();
  await t.link();
  const res = await t.call({ action: "calendars" });
  assert.deepEqual(answer(res), [200, { calendarList: true, calendars: [
    { id: PRIMARY_ID, summary: PRIMARY_LABEL, primary: true, selected: true },
    { id: SPORT, summary: "Sport", primary: false, selected: false },
  ] }]);
  assert.ok(!res.text.includes(OWNER_ADDRESS));
  const [list] = t.google.of(`${GOOGLE_CALENDAR_API}/users/me/calendarList`);
  assert.equal(list.headers.authorization, `Bearer ${ACCESS}`);
});

test("calendars, list: calendars that no longer exist are removed from the stored choice", async () => {
  const t = await setup();
  await t.link();
  await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] });
  t.google.calendars = t.google.calendars.filter((c) => c.id !== SPORT);
  const res = await t.call({ action: "calendars" });
  assert.deepEqual(res.json.calendars.map((c) => [c.id, c.selected]), [[PRIMARY_ID, true]]);
  assert.deepEqual(t.row().selected_calendars, [PRIMARY_ID]);
});

test("calendars, list: without the list right, the main agenda alone, and Google is not called at all", async () => {
  const t = await setup();
  t.google.scope = SCOPE_EVENTS;
  await t.link();
  const before = t.google.requests.length;
  assert.deepEqual((await t.call({ action: "calendars" })).json, { calendarList: false, calendars: [{ id: PRIMARY_ID, summary: PRIMARY_LABEL, primary: true, selected: true }] });
  assert.equal(t.google.requests.length, before);
});

test("calendars, list: a dead token (or an access token refused, 401) means 409 « needs_reconnect », and the token is erased", async () => {
  for (const kill of [(g) => { g.dead = true; }, (g) => { g.api = { status: 401, body: { error: { errors: [{ reason: "authError" }] } } }; }]) {
    const t = await setup();
    await t.link();
    kill(t.google);
    assert.deepEqual(answer(await t.call({ action: "calendars" })), [409, { error: "needs_reconnect" }]);
    assert.deepEqual([t.row().status, t.row().refresh_token_enc], ["needs_reconnect", null]);
    const before = t.google.requests.length;
    assert.deepEqual(answer(await t.call({ action: "calendars" })), [409, { error: "needs_reconnect" }]);
    assert.equal(t.google.requests.length, before, "à reconnecter : Google n'est plus appelé");
  }
});

test("calendars: Google down — 503 for the list and for saving, and the link stays as it was", async () => {
  const t = await setup();
  await t.link();
  for (const api of [{ status: 503, body: "panne" }, { status: 429, body: {} }, { status: 403, body: { error: { errors: [{ reason: "rateLimitExceeded" }] } } }]) {
    t.google.api = api;
    assert.deepEqual(answer(await t.call({ action: "calendars" })), [503, { error: "google_unavailable" }], `liste, ${api.status}`);
    assert.deepEqual(answer(await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] })), [503, { error: "google_unavailable" }], `choix, ${api.status}`);
  }
  assert.deepEqual([t.row().status, t.row().selected_calendars], ["active", [PRIMARY_ID]]);
  assert.equal(await t.storedToken(), REFRESH);
});

test("calendars: the choice is stored, unknown identifiers are ignored", async () => {
  const t = await setup();
  await t.link();
  assert.deepEqual(answer(await t.call({ action: "calendars", selected: [SPORT, "inconnu", PRIMARY_ID, SPORT] })), [200, { ok: true, selected: [PRIMARY_ID, SPORT] }]);
  assert.deepEqual(t.row().selected_calendars, [PRIMARY_ID, SPORT]);
  assert.deepEqual(answer(await t.call({ action: "calendars", selected: [] })), [200, { ok: true, selected: [] }]);
  assert.deepEqual(t.row().selected_calendars, []);
});

test("calendars: refused when not linked, when to reconnect, or when the choice is not a list of texts", async () => {
  const t = await setup();
  assert.deepEqual(answer(await t.call({ action: "calendars", selected: [PRIMARY_ID] })), [409, { error: "not_linked" }]);
  assert.deepEqual(answer(await t.call({ action: "calendars" })), [409, { error: "not_linked" }]);
  await t.link();
  for (const bad of [null, "primary", [1], [PRIMARY_ID, null], Array(201).fill("x")]) {
    assert.deepEqual(answer(await t.call({ action: "calendars", selected: bad })), [400, { error: "bad_calendars" }], JSON.stringify(bad)?.slice(0, 40));
  }
  assert.deepEqual(t.row().selected_calendars, [PRIMARY_ID]);
  t.google.dead = true;
  assert.deepEqual(answer(await t.call({ action: "calendars" })), [409, { error: "needs_reconnect" }]);
  assert.deepEqual(answer(await t.call({ action: "calendars", selected: [PRIMARY_ID] })), [409, { error: "needs_reconnect" }]);
});

// --- events --------------------------------------------------------------------

test("events: the chosen calendars only, local times, sorted; working locations left out; the read is dated", async () => {
  const t = await setup();
  await t.link();
  t.google.events.set(PRIMARY_ID, [
    event("e2", "Dentiste", `${DAY}T14:30`, `${DAY}T15:00`),
    event("lieu", "Bureau", `${DAY}T08:00`, `${DAY}T18:00`, { eventType: "workingLocation" }),
    event("e1", "Café", `${DAY}T09:00`, `${DAY}T09:30`),
    event("d1", "Train", `${NEXT_DAY}T08:00`, `${NEXT_DAY}T08:15`),
  ]);
  t.google.events.set(SPORT, [event("s1", "Piscine", `${DAY}T12:00`, `${DAY}T13:00`)]);
  const res = await t.read();
  assert.deepEqual(answer(res), [200, { linked: true, status: "active", fetchedAt: iso(), days: {
    [DAY]: [{ id: "e1", calendarId: PRIMARY_ID, start: "09:00", end: "09:30", title: "Café" }, { id: "e2", calendarId: PRIMARY_ID, start: "14:30", end: "15:00", title: "Dentiste" }],
    [NEXT_DAY]: [{ id: "d1", calendarId: PRIMARY_ID, start: "08:00", end: "08:15", title: "Train" }],
  } }]);
  const reads = t.google.eventReads();
  assert.deepEqual(reads.map((r) => r.base), [`${GOOGLE_CALENDAR_API}/calendars/primary/events`]);
  assert.deepEqual([reads[0].query.timeMin, reads[0].query.timeMax], Object.values(dayWindow(DAY, ZONE)));
  assert.equal(reads[0].headers.authorization, `Bearer ${ACCESS}`);
  assert.equal(t.row().last_read_at, iso());

  await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] });
  nowMs += MINUTE;
  assert.deepEqual((await t.read()).json.days[DAY].map((e) => e.id), ["e1", "s1", "e2"]);
});

test("events: a day other than yesterday, today or tomorrow is refused before anything is read", async () => {
  const t = await setup();
  await t.link();
  const calls = t.store.calls.length;
  for (const body of [{ localDate: "2026-11-20", timeZone: ZONE }, { localDate: DAY, timeZone: "Mars/Olympus" }, { localDate: DAY }, { timeZone: ZONE }, { localDate: "16/11/2026", timeZone: ZONE }]) {
    assert.deepEqual(answer(await t.call({ action: "events", ...body })), [400, { error: "bad_date" }], JSON.stringify(body));
  }
  assert.equal(t.store.calls.length, calls);
});

test("events: not linked, or to reconnect — said plainly, and Google is not called", async () => {
  const t = await setup();
  assert.deepEqual(answer(await t.read()), [200, { linked: false }]);
  await t.link();
  t.google.dead = true;
  assert.deepEqual(answer(await t.read()), [200, { linked: true, status: "needs_reconnect" }]);
  assert.deepEqual([t.row().status, t.row().refresh_token_enc], ["needs_reconnect", null]);
  const before = t.google.requests.length;
  assert.deepEqual(answer(await t.read()), [200, { linked: true, status: "needs_reconnect" }]);
  assert.equal(t.google.requests.length, before);
});

test("events: one read per minute and per account, then 429 with Retry-After; Google is not called for a refusal", async () => {
  const t = await setup();
  await t.link();
  assert.equal((await t.read()).status, 200);
  const before = t.google.requests.length;
  nowMs += 20 * 1000;
  const refused = await t.read();
  assert.deepEqual([refused.status, refused.json, refused.headers["retry-after"]], [429, { error: "too_many_requests" }, "40"]);
  assert.match(refused.headers["access-control-expose-headers"], /Retry-After/);
  assert.equal(t.google.requests.length, before);
  nowMs += 39 * 1000;
  assert.deepEqual([(await t.read()).headers["retry-after"]], ["1"]);
  nowMs += 1000;
  assert.equal((await t.read()).status, 200);
  // La limite est par compte.
  await t.link({ session: SESSION_B });
  assert.equal((await t.read({ session: SESSION_B })).status, 200);
});

test("events: two reads at the same instant — one is served, the other refused", async () => {
  const t = await setup();
  await t.link();
  const both = await Promise.all([t.read(), t.read()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
  assert.equal(both.find((r) => r.status === 429).headers["retry-after"], "60");
  assert.equal(t.google.eventReads().length, 1);
});

test("events: a calendar that no longer exists is removed from the choice; the others are still read", async () => {
  const t = await setup();
  await t.link();
  await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] });
  t.google.events.set(PRIMARY_ID, [event("e1", "Café", `${DAY}T09:00`, `${DAY}T09:30`)]);
  t.google.events.delete(SPORT);
  const res = await t.read();
  assert.deepEqual([res.status, res.json.days[DAY].map((e) => e.id)], [200, ["e1"]]);
  assert.deepEqual(t.row().selected_calendars, [PRIMARY_ID]);
});

test("events: nothing chosen — an empty answer, without reading any calendar", async () => {
  const t = await setup();
  await t.link();
  await t.call({ action: "calendars", selected: [] });
  const res = await t.read();
  assert.deepEqual([res.status, res.json.days], [200, { [DAY]: [], [NEXT_DAY]: [] }]);
  assert.equal(t.google.eventReads().length, 0);
});

test("events: Google slow, down or over quota — 503, the link stays, and the next try waits its minute", async () => {
  const t = await setup({ budgetMs: 30 });
  await t.link();
  for (const api of [{ status: 500, body: "panne" }, { status: 429, body: {} }, { status: 403, body: { error: { errors: [{ reason: "userRateLimitExceeded" }] } } }]) {
    t.google.api = api;
    assert.deepEqual(answer(await t.read()), [503, { error: "google_unavailable" }], String(api.status));
    assert.equal((await t.read()).status, 429, "une lecture en échec compte aussi : Google n'est pas rappelé en boucle");
    nowMs += MINUTE;
  }
  t.google.api = null;
  t.google.hang = true;
  assert.deepEqual(answer(await t.read()), [503, { error: "google_unavailable" }]);
  assert.equal(t.row().status, "active");
  t.google.hang = false;
  assert.equal(await t.storedToken(), REFRESH);
});

test("events: Google gets one time budget for the whole read (jeton + événements), not one per request; each call to the function gets a new one", async () => {
  // Budget 100 ms, chaque réponse de Google en 60 ms : jeton (60) + événements
  // (60) = 120 ms, la lecture est coupée. Avec 100 ms par demande, elle passait.
  const t = await setup({ budgetMs: 100 });
  await t.link();
  t.google.delay = 60;
  assert.deepEqual(answer(await t.read()), [503, { error: "google_unavailable" }]);
  assert.match(t.logs.at(-1), /timeout/);
  nowMs += MINUTE;
  t.google.delay = 30;
  assert.equal((await t.read()).status, 200, "nouvel appel, nouveau budget");
});

test("events: one failing calendar fails the whole read — never a half answer", async () => {
  const t = await setup();
  await t.link();
  await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] });
  t.google.events.set(PRIMARY_ID, [event("e1", "Café", `${DAY}T09:00`, `${DAY}T09:30`)]);
  t.google.events.set(SPORT, { status: 500, body: "panne" });
  assert.deepEqual(answer(await t.read()), [503, { error: "google_unavailable" }]);
});

test("events: an access token Google refuses (401) means « needs_reconnect »", async () => {
  const t = await setup();
  await t.link();
  t.google.events.set(PRIMARY_ID, { status: 401, body: { error: { errors: [{ reason: "authError" }] } } });
  assert.deepEqual(answer(await t.read()), [200, { linked: true, status: "needs_reconnect" }]);
  assert.deepEqual([t.row().status, t.row().refresh_token_enc], ["needs_reconnect", null]);
});

test("key rotation: a token stored under an older key is read, then stored again under the current key", async () => {
  const first = await setup({ keys: { 1: KEY_1 } });
  await first.link();
  const old = first.row().refresh_token_enc;
  const t = await setup({ keys: { 1: KEY_1, 2: KEY_2 }, store: first.store });
  assert.equal((await t.read()).status, 200);
  assert.deepEqual([t.row().key_version, t.row().refresh_token_enc === old], [2, false]);
  assert.equal(await t.storedToken(), REFRESH);
  const onlyNew = await setup({ keys: { 2: KEY_2 }, store: first.store, at: "2026-11-16T09:05:00.000Z" });
  assert.equal((await onlyNew.read()).status, 200, "l'ancienne clé peut alors être retirée");
});

test("a token that cannot be decrypted (key missing) is our failure: 500, and the link is left untouched", async () => {
  const first = await setup({ keys: { 1: KEY_1 } });
  await first.link();
  const t = await setup({ keys: { 1: KEY_2 }, store: first.store });
  for (const body of [{ action: "events", localDate: DAY, timeZone: ZONE }, { action: "calendars" }]) {
    assert.deepEqual(answer(await t.call(body)), [500, { error: "server_error" }], body.action);
  }
  assert.equal(t.row().status, "active");
  assert.equal(await first.storedToken(), REFRESH);
  assert.equal(t.google.requests.length, 0);
});

// --- unlink --------------------------------------------------------------------

test("unlink: the token is revoked at Google (in the request body), then the link and the states are erased", async () => {
  const t = await setup();
  await t.link();
  await t.call({ action: "start" });
  assert.deepEqual(answer(await t.call({ action: "unlink" })), [200, { linked: false, revoked: true }]);
  const [revocation] = t.google.of(GOOGLE_REVOKE_URL);
  assert.equal(revocation.form.token, REFRESH);
  assert.ok(!revocation.url.includes(REFRESH));
  assert.deepEqual([t.row(), t.store.states.length], [null, 0]);
  assert.deepEqual(answer(await t.call({ action: "status" })), [200, { linked: false }]);
  assert.deepEqual(answer(await t.call({ action: "unlink" })), [200, { linked: false, revoked: true }], "sans lien : rien à révoquer");
});

test("unlink: Google down, silent or refusing — the link is erased all the same, and the answer says « revoked: false »", async () => {
  for (const breakGoogle of [(g) => { g.revoke = 503; }, (g) => { g.revoke = 400; }, (g) => { g.revoke = "throw"; }, (g) => { g.hang = true; }]) {
    const t = await setup({ budgetMs: 30 });
    await t.link();
    breakGoogle(t.google);
    assert.deepEqual(answer(await t.call({ action: "unlink" })), [200, { linked: false, revoked: false }]);
    assert.equal(t.row(), null);
  }
});

test("unlink: a link from another account is never touched", async () => {
  const t = await setup();
  await t.link();
  await t.link({ session: SESSION_B });
  await t.call({ action: "unlink" });
  assert.deepEqual([t.row(USER_A), t.row(USER_B).status], [null, "active"]);
});

test("unlink: if the database refuses to erase, the answer is never « unlinked »", async () => {
  const t = await setup();
  await t.link();
  t.store.failing.add("deleteConnection");
  assert.deepEqual(answer(await t.call({ action: "unlink" })), [500, { error: "server_error" }]);
});

// --- Fidélité au banc -------------------------------------------------------------

test("the real function and the bench's fake function answer alike in the same situations (the app is built against the bench)", async () => {
  const t = await setup();
  const fake = createFakeAgenda({ appOrigin: () => "http://127.0.0.1:1", googleOrigin: () => "http://faux-google.supabase.co:2" });
  const viaFake = (body, { userId = USER_A, method = "POST" } = {}) => new Promise((done) => {
    fake.handleFunction({ method }, body, userId, (status, json, headers = {}) => done({ status, json, headers }));
  });
  const pad = (n) => String(n).padStart(2, "0");
  const today = new Date();
  const machineDay = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  // Forme d'une réponse : mêmes clés, mêmes sortes de valeurs (les jours et les identifiants diffèrent).
  const shape = (value, key) => {
    if (key === "days") return Object.values(value).map((list) => shape(list));
    if (Array.isArray(value)) return value.slice(0, 1).map((item) => shape(item));
    if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, shape(value[k], k)]));
    return typeof value;
  };
  const same = (label, real, bench) => assert.deepEqual([real.status, real.json], [bench.status, bench.json], label);
  const sameShape = (label, real, bench) => assert.deepEqual([real.status, shape(real.json)], [bench.status, shape(bench.json)], label);

  same("sans session", await t.call({ action: "status" }, { session: null }), await viaFake({ action: "status" }, { userId: null }));
  same("autre méthode", await t.call(null, { method: "GET" }), await viaFake(null, { method: "GET" }));
  same("action inconnue", await t.call({ action: "tout-effacer" }), await viaFake({ action: "tout-effacer" }));
  same("status sans lien", await t.call({ action: "status" }), await viaFake({ action: "status" }));
  same("events sans lien", await t.read(), await viaFake({ action: "events", localDate: machineDay, timeZone: ZONE }));
  same("calendars sans lien", await t.call({ action: "calendars", selected: [PRIMARY_ID] }), await viaFake({ action: "calendars", selected: ["principal"] }));
  same("liste des agendas sans lien", await t.call({ action: "calendars" }), await viaFake({ action: "calendars" }));
  same("unlink sans lien", await t.call({ action: "unlink" }), await viaFake({ action: "unlink" }));
  same("mauvais state", await t.call({ action: "finish", code: CODE, state: "A".repeat(43) }), await viaFake({ action: "finish", code: CODE, state: "A".repeat(43) }));
  same("mauvais jour", await t.call({ action: "events", localDate: "2020-01-01", timeZone: ZONE }), await viaFake({ action: "events", localDate: "2020-01-01", timeZone: ZONE }));
  sameShape("start", await t.call({ action: "start" }), await viaFake({ action: "start" }));

  await t.link();
  fake.control.link(USER_A);
  t.google.events.set(PRIMARY_ID, [event("e1", "Café", `${DAY}T09:00`, `${DAY}T09:30`)]);
  fake.control.setEvents(USER_A, [{ id: "e1", calendarId: "principal", day: 0, start: "09:00", end: "09:30", title: "Café" }]);
  sameShape("status lié", await t.call({ action: "status" }), await viaFake({ action: "status" }));
  sameShape("liste des agendas", await t.call({ action: "calendars" }), await viaFake({ action: "calendars" }));
  sameShape("calendars", await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT, "inconnu"] }), await viaFake({ action: "calendars", selected: ["principal", "sport", "inconnu"] }));
  same("mauvais choix", await t.call({ action: "calendars", selected: "primary" }), await viaFake({ action: "calendars", selected: "principal" }));
  const realRead = await t.read();
  const benchRead = await viaFake({ action: "events", localDate: machineDay, timeZone: ZONE });
  sameShape("events", realRead, benchRead);
  assert.deepEqual(Object.values(realRead.json.days)[0].map((e) => [e.start, e.end, e.title]), Object.values(benchRead.json.days)[0].map((e) => [e.start, e.end, e.title]));

  fake.control.setRateLimit("events", 40);
  const [realLimit, benchLimit] = [await t.read(), await viaFake({ action: "events", localDate: machineDay, timeZone: ZONE })];
  same("lecture refusée", realLimit, benchLimit);
  for (const refused of [realLimit, benchLimit]) assert.match(refused.headers["retry-after"], /^[1-9]\d*$/);
  fake.control.setRateLimit("events", null);

  t.google.dead = true;
  fake.control.killToken(USER_A);
  nowMs += MINUTE;
  same("events à reconnecter", await t.read(), await viaFake({ action: "events", localDate: machineDay, timeZone: ZONE }));
  // Les identifiants diffèrent (vrais / du banc) : même forme, même état.
  const [realDead, benchDead] = [await t.call({ action: "status" }), await viaFake({ action: "status" })];
  sameShape("status à reconnecter", realDead, benchDead);
  assert.deepEqual([realDead.json.status, benchDead.json.status], ["needs_reconnect", "needs_reconnect"]);
  same("calendars à reconnecter", await t.call({ action: "calendars", selected: [PRIMARY_ID] }), await viaFake({ action: "calendars", selected: ["principal"] }));
  same("liste des agendas à reconnecter", await t.call({ action: "calendars" }), await viaFake({ action: "calendars" }));
  same("unlink", await t.call({ action: "unlink" }), await viaFake({ action: "unlink" }));
});

// --- Rien de secret ne sort -----------------------------------------------------

test("no token, key, secret, state, code, title or address in any log line; no token, key or secret in any answer", async () => {
  const t = await setup({ budgetMs: 30 });
  const { state } = await t.link();
  t.google.events.set(PRIMARY_ID, [event("e1", "Rendez-vous chez le dentiste", `${DAY}T09:00`, `${DAY}T09:30`)]);
  await t.call({ action: "status" });
  await t.call({ action: "calendars", selected: [PRIMARY_ID, SPORT] });
  await t.read();
  await t.read();
  t.google.api = { status: 500, body: `panne avec ${ACCESS}` };
  nowMs += MINUTE;
  await t.read();
  await t.call({ action: "status" });
  t.google.api = null;
  t.store.failing.add("loadConnection");
  await t.call({ action: "status" });
  t.store.failing.clear();
  await t.call({ action: "status" }, { session: PUBLIC_KEY });
  await t.call({ action: "finish", code: CODE, state });
  t.google.dead = true;
  nowMs += MINUTE;
  await t.read();
  t.google.dead = false;
  await t.link();
  t.google.revoke = 503;
  await t.call({ action: "unlink" });

  assert.ok(t.logs.length >= 12, `${t.logs.length} lignes de journal`);
  const allowed = ["event", "action", "userId", "outcome", "kind", "httpStatus", "reason", "calendars", "events", "skipped", "removed", "ms", "retryAfter", "keyVersion", "revoked"];
  for (const line of t.logs) {
    const parsed = JSON.parse(line);
    assert.match(parsed.event, /^agenda_[a-z_]+$/, line);
    assert.deepEqual(Object.keys(parsed).filter((key) => !allowed.includes(key)), [], line);
    assert.ok(!line.includes("[retiré]"), `valeur retirée du journal, donc mal formée à la source : ${line}`);
  }
  const secrets = [REFRESH, ACCESS, CLIENT_SECRET, KEY_1, CODE, state, SESSION_A, PUBLIC_KEY, DB_SECRET];
  const everyLog = t.logs.join("\n");
  for (const secret of [...secrets, "dentiste", "Sport", "example.test", "@", "panne"]) assert.ok(!everyLog.includes(secret), `journal : « ${secret} »`);
  const everyAnswer = t.outputs.map((o) => `${o.text}\n${JSON.stringify(o.headers)}`).join("\n");
  for (const secret of [REFRESH, ACCESS, CLIENT_SECRET, KEY_1, CODE, SESSION_A, DB_SECRET, OWNER_ADDRESS, "panne", "AuthInvalidJwtError"]) assert.ok(!everyAnswer.includes(secret), `réponse : « ${secret} »`);
  // Le state ne revient que dans le lien de départ, jamais ailleurs.
  assert.equal(t.outputs.filter((o) => o.text.includes(state)).length, 1);
  // Le journal dit quand même l'essentiel.
  const outcomes = t.logs.map((line) => JSON.parse(line)).map((l) => `${l.action ?? "-"}:${l.outcome}`);
  for (const expected of ["start:ok", "finish:ok", "events:ok", "events:too_many_requests", "events:google_unavailable", "status:server_error", "-:unauthorized", "finish:bad_state", "events:needs_reconnect"]) {
    assert.ok(outcomes.includes(expected), `${expected} absent de ${outcomes.join(", ")}`);
  }
});

test("an unexpected failure answers 500 without its message, and a failing log never breaks the answer", async () => {
  const t = await setup();
  t.store.failing.add("loadConnection");
  const res = await t.call({ action: "status" });
  assert.deepEqual(answer(res), [500, { error: "server_error" }]);
  assert.ok(!res.text.includes(DB_SECRET) && !t.logs.join("").includes(DB_SECRET));
  const mute = createAgendaHandler({
    appOrigin: APP, getClaims: t.auth.getClaims, store: fakeStore(), keyring: t.keyring, now,
    provider: createGoogleProvider({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT, fetchFn: t.google.fetch }),
    log: () => { throw new Error("journal en panne"); },
  });
  const response = await mute(new Request(FUNCTION_URL, { method: "POST", headers: { origin: APP, authorization: `Bearer ${SESSION_A}` }, body: JSON.stringify({ action: "status" }) }));
  assert.deepEqual([response.status, await response.json()], [200, { linked: false }]);
});

// --- Réglages --------------------------------------------------------------------

const ENV = {
  SUPABASE_URL: "https://projet.example.test", SUPABASE_SERVICE_ROLE_KEY: "fausse-cle-de-service",
  GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, AGENDA_REDIRECT_URI: REDIRECT, APP_ORIGIN: APP,
  AGENDA_TOKEN_KEY_V1: KEY_1, AUTRE_REGLAGE: "ignoré",
};

test("settings: read from the environment, nothing else is taken", () => {
  assert.deepEqual(readConfig(ENV), {
    supabaseUrl: ENV.SUPABASE_URL, serviceKey: ENV.SUPABASE_SERVICE_ROLE_KEY, googleClientId: CLIENT_ID, googleClientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT, appOrigin: APP,
  });
});

test("settings: a missing or inconsistent one stops the function with a short code, never with the value", () => {
  const code = (expected) => (err) => err instanceof ConfigError && err.code === expected && !String(err.message).includes("fausse") && !String(err.message).includes("faux");
  const without = (name) => ({ ...ENV, [name]: undefined });
  assert.throws(() => readConfig(without("SUPABASE_URL")), code("missing_supabase_url"));
  assert.throws(() => readConfig(without("SUPABASE_SERVICE_ROLE_KEY")), code("missing_service_key"));
  assert.throws(() => readConfig(without("GOOGLE_CLIENT_ID")), code("missing_google_client_id"));
  assert.throws(() => readConfig({ ...ENV, GOOGLE_CLIENT_SECRET: "" }), code("missing_google_client_secret"));
  assert.throws(() => readConfig(without("AGENDA_REDIRECT_URI")), code("bad_redirect_uri"));
  for (const bad of ["http://app.example.test/agenda-retour.html", `${APP}/autre-page.html`, `${REDIRECT}?x=1`, `${REDIRECT}#x`, "agenda-retour.html"]) {
    assert.throws(() => readConfig({ ...ENV, AGENDA_REDIRECT_URI: bad }), code("bad_redirect_uri"), bad);
  }
  // L'adresse de l'app doit être exactement l'origine de la page de retour.
  for (const bad of [undefined, `${APP}/`, `${APP}/mon-app`, "https://ailleurs.example.test", "*", "app.example.test"]) {
    assert.throws(() => readConfig({ ...ENV, APP_ORIGIN: bad }), code("bad_app_origin"), String(bad));
  }
  assert.throws(() => readConfig(null), ConfigError);
});

// --- index.ts ---------------------------------------------------------------------
// index.ts tourne sous Deno et n'est pas exécuté ici : ces tests relisent son texte.

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const codeOnly = (source) => source.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
const indexSource = read("./index.ts");
const indexCode = codeOnly(indexSource);

test("index.ts: the pinned Supabase library and the five local modules, nothing else", () => {
  const imports = [...indexCode.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(imports, ["./agendaHandler.js", "./agendaServerLogic.js", "./agendaStore.js", "./googleProvider.js", "./tokenCrypto.js", "npm:@supabase/supabase-js@2.115.0"]);
  assert.doesNotMatch(indexCode, /\bimport\s*\(/);
  const sibling = read("../send-reminders/index.ts").match(/npm:@supabase\/supabase-js@[\d.]+/)[0];
  assert.ok(indexCode.includes(sibling), "même version que send-reminders");
});

test("index.ts: the session is verified inside the function with getClaims, on a client that keeps no session", () => {
  assert.match(indexCode, /getClaims: \(token: string\) => admin\.auth\.getClaims\(token\)/);
  for (const option of ["persistSession: false", "autoRefreshToken: false", "detectSessionInUrl: false"]) assert.ok(indexCode.includes(option), option);
  assert.doesNotMatch(indexCode, /getSession|setSession|signIn|getUser\(/);
});

test("index.ts: verify_jwt stays on — deployed without --no-verify-jwt, and no config file turns it off", () => {
  assert.match(indexSource, /supabase functions deploy agenda --project-ref <réf>/);
  assert.match(indexSource, /SANS\s+`?--no-verify-jwt/);
  assert.ok(!/deploy agenda[^\n]*--no-verify-jwt/.test(indexSource));
  const config = new URL("../../config.toml", import.meta.url);
  assert.ok(!existsSync(config) || !/verify_jwt\s*=\s*false/.test(readFileSync(config, "utf8")));
});

test("index.ts: a single way to the logs, fed with whitelisted lines only; no error text ever goes out", () => {
  assert.deepEqual(indexCode.match(/console\.\w+\([^)]*\)/g), ["console.log(line)"]);
  assert.doesNotMatch(indexCode, /\.message|\.stack|String\(err|JSON\.stringify\(err|`\$\{err/);
  assert.match(indexCode, /logLine\("agenda_error"/);
});

test("index.ts: no address, no key and no setting value of its own; everything comes from the environment", () => {
  assert.deepEqual(indexCode.match(/https?:\/\/[^\s"'`]+/g) ?? [], []);
  assert.deepEqual(indexCode.match(/Deno\.env\.\w+\([^)]*\)/g), ["Deno.env.toObject()"]);
  assert.match(indexCode, /readConfig\(env\)/);
  assert.match(indexCode, /importKeyring\(keysFromEnv\(env\)\)/);
  for (const name of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "AGENDA_REDIRECT_URI", "APP_ORIGIN", "AGENDA_TOKEN_KEY_V1"]) assert.ok(indexSource.includes(name), `${name} absent de l'en-tête`);
});

test("the handler and the store use no network, no Supabase client and no Deno or Node module of their own", () => {
  for (const file of ["./agendaHandler.js", "./agendaStore.js"]) {
    const source = codeOnly(read(file));
    assert.doesNotMatch(source, /\bimport\b[^;]*from\s+["'](?!\.\/)/, `${file} : import hors du dossier`);
    assert.doesNotMatch(source, /\bimport\s*\(/, `${file} : import dynamique`);
    assert.doesNotMatch(source, /\b(require|Deno|process|Buffer|createClient|fetch)\b/, `${file} : dépendance d'un environnement`);
    assert.doesNotMatch(source, /console\./, `${file} : écriture directe dans les journaux`);
    assert.deepEqual(source.match(/https?:\/\/[^\s"'`]+/g) ?? [], [], `${file} : adresse`);
  }
});

test("every error code the function can answer is written in the exchange contract (bench, fakeAgenda.js)", () => {
  const contract = read("../../../scripts/bench/fakeAgenda.js").split("\n").filter((line) => line.startsWith("//")).join("\n");
  // Tout refus passe par fail(code HTTP, "code") ; les règles pures fournissent les quatre autres.
  const codes = [...new Set([...codeOnly(read("./agendaHandler.js")).matchAll(/\bfail\(\d{3}, "([a-z_]+)"/g)].map((m) => m[1]))];
  assert.ok(codes.length >= 12, codes.join(", "));
  for (const code of [...codes, "state_expired", "bad_date", "bad_calendars", "needs_reconnect"]) assert.ok(contract.includes(`"${code}"`), `${code} absent du contrat`);
});
