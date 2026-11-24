import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAgendaApi, AGENDA_ACTIONS, AGENDA_FUNCTION_URL } from "./agendaApi.js";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./supabaseClient.js";
import { REQUEST_TIMEOUT_MS } from "./agendaLogic.js";
import { ALLOWED_REQUEST_HEADERS } from "./supabase/functions/agenda/agendaHandler.js";

// Appel de la fonction serveur « agenda ». Aucun réseau ni navigateur : un faux
// fetch note chaque requête, une fausse session donne le jeton.
const URL_ = "https://projet.test/functions/v1/agenda";
const ANON = "cle-publique-du-test";
const TOKEN = "jeton-de-session-du-test";
const USER = "11111111-1111-4111-8111-111111111111";
const session = (over = {}) => ({ access_token: TOKEN, user: { id: USER }, ...over });

function reply(status, body, headers = {}) {
  return new Response(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body), {
    status, headers: { "content-type": "application/json", ...headers },
  });
}

function setup({ answer = () => reply(200, { linked: false }), getSession = async () => session(), allowed = true, online = true, timeoutMs = 200 } = {}) {
  const sent = [];
  let sessionReads = 0;
  const api = createAgendaApi({
    functionUrl: URL_,
    anonKey: ANON,
    readSession: async () => { sessionReads += 1; return getSession(); },
    isAllowed: () => allowed,
    isOnline: () => online,
    post: async (url, init) => { sent.push({ url, init }); return answer(url, init); },
    timeoutMs,
  });
  return { api, sent, sessionReads: () => sessionReads };
}

const headersOf = (request) => {
  const h = new Headers(request.init.headers);
  return Object.fromEntries([...h.entries()]);
};

// --- La requête ----------------------------------------------------------------------------

test("one POST to the function, body = the action and its parameters, as JSON", async () => {
  const { api, sent } = setup();
  await api.call("calendars", { selected: ["principal", "sport"] }, { userId: USER });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, URL_);
  assert.equal(sent[0].init.method, "POST");
  assert.equal(typeof sent[0].init.body, "string", "le banc relit l'action dans un corps texte");
  assert.deepEqual(JSON.parse(sent[0].init.body), { action: "calendars", selected: ["principal", "sport"] });
  assert.ok(sent[0].init.signal, "la requête peut être coupée au bout du délai");
});

test("a parameter can never replace the action", async () => {
  const { api, sent } = setup();
  await api.call("status", { action: "unlink" }, { userId: USER });
  assert.equal(JSON.parse(sent[0].init.body).action, "status");
});

test("authorization always carries the session token, never the public key; apikey is the public key", async () => {
  const { api, sent } = setup();
  for (const action of AGENDA_ACTIONS) await api.call(action, {}, { userId: USER });
  assert.equal(sent.length, 6, "les six actions du contrat");
  for (const request of sent) {
    const h = headersOf(request);
    assert.equal(h.authorization, `Bearer ${TOKEN}`);
    assert.notEqual(h.authorization, `Bearer ${ANON}`);
    assert.ok(!h.authorization.includes(ANON));
    assert.equal(h.apikey, ANON);
    assert.equal(h["content-type"], "application/json");
  }
});

test("no call when the session token is missing, empty, the public key, or another account's", async () => {
  for (const [label, getSession] of [
    ["pas de session", async () => null],
    ["jeton absent", async () => session({ access_token: undefined })],
    ["jeton vide", async () => session({ access_token: "" })],
    ["clé publique à la place du jeton", async () => session({ access_token: ANON })],
    ["autre compte", async () => session({ user: { id: "22222222-2222-4222-8222-222222222222" } })],
    ["compte absent", async () => session({ user: null })],
    ["lecture de session en échec", async () => { throw new Error("stockage"); }],
  ]) {
    const { api, sent } = setup({ getSession });
    assert.deepEqual(await api.call("status", {}, { userId: USER }), { error: "no_session" }, label);
    assert.equal(sent.length, 0, label);
  }
  const { api, sent } = setup();
  assert.deepEqual(await api.call("status", {}, {}), { error: "no_session" }, "sans compte attendu, aucun appel");
  assert.equal(sent.length, 0);
});

test("every header sent is in the list the function allows (CORS, agendaHandler.js)", async () => {
  const allowed = ALLOWED_REQUEST_HEADERS.split(",").map((h) => h.trim().toLowerCase());
  const { api, sent } = setup();
  await api.call("finish", { code: "c", state: "s" }, { userId: USER });
  const names = Object.keys(headersOf(sent[0]));
  assert.deepEqual(names.sort(), ["apikey", "authorization", "content-type"]);
  for (const name of names) assert.ok(allowed.includes(name), `${name} n'est pas dans ALLOWED_REQUEST_HEADERS`);
});

test("only the actions of the contract; anything else is refused without network", async () => {
  assert.deepEqual([...AGENDA_ACTIONS].sort(), ["calendars", "events", "finish", "start", "status", "unlink"]);
  const { api, sent } = setup();
  for (const action of ["", "delete", "__proto__", null, 3]) {
    assert.deepEqual(await api.call(action, {}, { userId: USER }), { error: "bad_action" }, String(action));
  }
  assert.equal(sent.length, 0);
});

// --- Quand rien ne part ------------------------------------------------------------------------

test("session not verified (server gate closed) or device offline: « offline », no network, no session read", async () => {
  for (const options of [{ allowed: false }, { online: false }]) {
    const { api, sent, sessionReads } = setup(options);
    assert.deepEqual(await api.call("status", {}, { userId: USER }), { error: "offline" }, JSON.stringify(options));
    assert.equal(sent.length, 0);
    assert.equal(sessionReads(), 0);
  }
});

// --- La réponse --------------------------------------------------------------------------------

test("the answer: status, JSON body, Retry-After", async () => {
  const ok = setup({ answer: () => reply(200, { linked: true, status: "active", calendarList: true, selected: ["principal"] }) });
  assert.deepEqual(await ok.api.call("status", {}, { userId: USER }),
    { status: 200, body: { linked: true, status: "active", calendarList: true, selected: ["principal"] }, retryAfter: null });
  const limited = setup({ answer: () => reply(429, { error: "too_many_requests" }, { "retry-after": "120" }) });
  assert.deepEqual(await limited.api.call("start", {}, { userId: USER }), { status: 429, body: { error: "too_many_requests" }, retryAfter: "120" });
  const refused = setup({ answer: () => reply(400, { error: "bad_state" }) });
  assert.deepEqual(await refused.api.call("finish", { code: "c", state: "s" }, { userId: USER }), { status: 400, body: { error: "bad_state" }, retryAfter: null });
});

test("an unreadable body gives body null, the status stays", async () => {
  for (const raw of ["pas du json", "", "<html>"]) {
    const { api } = setup({ answer: () => reply(502, raw, { "content-type": "text/html" }) });
    assert.deepEqual(await api.call("status", {}, { userId: USER }), { status: 502, body: null, retryAfter: null }, raw);
  }
});

test("a network cut gives « network »", async () => {
  const { api } = setup({ answer: () => { throw new TypeError("Failed to fetch"); } });
  assert.deepEqual(await api.call("status", {}, { userId: USER }), { error: "network" });
});

test("the delay counts from the start: a stuck session read, a stuck request or a stuck body all give « timeout »", async () => {
  const never = () => new Promise(() => {});
  const cases = [
    ["session bloquée", { getSession: never }],
    ["requête bloquée", { answer: (_url, init) => new Promise((_ok, ko) => init.signal.addEventListener("abort", () => ko(new DOMException("aborted", "AbortError")))) }],
    ["requête qui ignore l'arrêt", { answer: never }],
    ["corps bloqué", { answer: () => ({ status: 200, headers: new Headers(), json: never }) }],
  ];
  for (const [label, options] of cases) {
    const { api } = setup({ ...options, timeoutMs: 30 });
    const t0 = Date.now();
    assert.deepEqual(await api.call("status", {}, { userId: USER }), { error: "timeout" }, label);
    assert.ok(Date.now() - t0 < 1000, `${label} : rendu au bout du délai`);
  }
});

test("the request is aborted when the delay is over", async () => {
  let signal;
  const { api } = setup({ timeoutMs: 30, answer: (_url, init) => { signal = init.signal; return new Promise(() => {}); } });
  await api.call("status", {}, { userId: USER });
  assert.equal(signal.aborted, true);
});

test("the default delay is the app's (6 s)", () => {
  assert.equal(REQUEST_TIMEOUT_MS, 6000);
  const source = readFileSync(new URL("./agendaApi.js", import.meta.url), "utf8");
  assert.match(source, /timeoutMs = REQUEST_TIMEOUT_MS/);
});

// --- Rien ne fuit --------------------------------------------------------------------------------

test("nothing is written to the console, even on failure (the code of Google travels in the body)", async () => {
  const seen = [];
  const names = ["log", "info", "warn", "error", "debug", "trace"];
  const original = Object.fromEntries(names.map((n) => [n, console[n]]));
  for (const n of names) console[n] = (...args) => { seen.push(args); };
  try {
    for (const answer of [() => reply(200, {}), () => reply(500, "x"), () => { throw new TypeError("coupé"); }]) {
      const { api } = setup({ answer });
      await api.call("finish", { code: "CODE-SECRET", state: "STATE-SECRET" }, { userId: USER });
    }
    const { api } = setup({ getSession: async () => { throw new Error("stockage"); } });
    await api.call("finish", { code: "CODE-SECRET", state: "STATE-SECRET" }, { userId: USER });
  } finally {
    for (const n of names) console[n] = original[n];
  }
  assert.deepEqual(seen, []);
});

test("agendaApi.js has no console call and never stores anything", () => {
  const source = readFileSync(new URL("./agendaApi.js", import.meta.url), "utf8")
    .split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
  for (const forbidden of [/\bconsole\./, /localStorage/, /sessionStorage/, /indexedDB/, /\bdocument\b/]) assert.doesNotMatch(source, forbidden);
});

// --- L'adresse ---------------------------------------------------------------------------------------

test("the function address is the project's, and the CSP of index.html lets the page reach it", () => {
  assert.equal(AGENDA_FUNCTION_URL, `${SUPABASE_URL}/functions/v1/agenda`);
  assert.match(SUPABASE_ANON_KEY, /^sb_publishable_/, "la clé publique, jamais une clé secrète");
  const csp = readFileSync(new URL("./index.html", import.meta.url), "utf8").match(/connect-src ([^;]+);/)[1].split(/\s+/);
  assert.ok(csp.includes(new URL(AGENDA_FUNCTION_URL).origin), "connect-src doit contenir l'origine de la fonction");
});
