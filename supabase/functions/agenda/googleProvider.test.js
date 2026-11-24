import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GOOGLE_AUTH_ORIGIN, GOOGLE_AUTH_URL, GOOGLE_CALENDAR_API, GOOGLE_REVOKE_URL, GOOGLE_BUDGET_MS, GOOGLE_TOKEN_URL,
  GoogleError, classifyGoogleFailure, createGoogleProvider, isTemporary, needsReconnect,
} from "./googleProvider.js";
import { PRIMARY_ID, SCOPE_EVENTS, SCOPE_LIST } from "./agendaServerLogic.js";
import { GOOGLE_AUTH_PATH, REAL_GOOGLE_AUTH_ORIGIN, realGoogleAddresses } from "../../../scripts/bench/fakeGoogle.js";
import { createFakeAgenda } from "../../../scripts/bench/fakeAgenda.js";

// Fournisseur Google de la fonction « agenda », essayé avec un FAUX Google :
// `fetchFn` est fourni par le test, rien ne part sur le réseau. Tous les
// jetons, secrets et titres sont inventés.
const CONFIG = { clientId: "faux-client.apps.example.test", clientSecret: "faux-secret-client", redirectUri: "https://app.example.test/agenda-retour.html" };
const ACCESS = "faux-jeton-acces";
const REFRESH = "faux-jeton-de-reconnexion";
const SECRETS = [CONFIG.clientSecret, ACCESS, REFRESH, "faux-code-google"];

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

// Faux Google : `answers` est une liste de réponses (ou de fonctions), servies dans l'ordre.
function fakeGoogle(answers, { budgetMs, clock } = {}) {
  const requests = [];
  const queue = [...answers];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const body = typeof init.body === "string" ? Object.fromEntries(new URLSearchParams(init.body)) : null;
    requests.push({ url: String(url), origin: u.origin, path: u.pathname, query: Object.fromEntries(u.searchParams), method: init.method ?? "GET", headers: init.headers ?? {}, body, init });
    const next = queue.shift();
    if (!next) throw new Error("faux Google : demande inattendue");
    return typeof next === "function" ? next(url, init) : next;
  };
  const provider = createGoogleProvider({ ...CONFIG, fetchFn, ...(budgetMs ? { budgetMs } : {}), ...(clock ? { clock } : {}) });
  return { provider, requests };
}
const kind = (expected) => (err) => err instanceof GoogleError && err.kind === expected;

// Horloge simulée : l'heure n'avance que quand le test la fait avancer, et un
// minuteur ne part que quand le test le déclenche. Aucun minuteur réel.
function fakeClock(start = 1_000_000) {
  let time = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    advance: (ms) => { time += ms; },
    pending: () => [...timers.values()].map((t) => t.ms),
    // Déclenche tous les minuteurs en attente, à l'heure actuelle (même en avance).
    fireAll: () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } },
  };
}
const settle = () => new Promise((ok) => setImmediate(ok));

test("addresses: the consent screen is the one the bench rewrites, and only three Google hosts are ever called", () => {
  assert.equal(GOOGLE_AUTH_ORIGIN, REAL_GOOGLE_AUTH_ORIGIN);
  assert.equal(GOOGLE_AUTH_URL, `${REAL_GOOGLE_AUTH_ORIGIN}${GOOGLE_AUTH_PATH}`);
  assert.equal(GOOGLE_TOKEN_URL, "https://oauth2.googleapis.com/token");
  assert.equal(GOOGLE_REVOKE_URL, "https://oauth2.googleapis.com/revoke");
  assert.equal(GOOGLE_CALENDAR_API, "https://www.googleapis.com/calendar/v3");
  assert.equal(GOOGLE_BUDGET_MS, 5000);
  for (const address of [GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL, GOOGLE_REVOKE_URL, GOOGLE_CALENDAR_API]) assert.equal(realGoogleAddresses(address).length, 1, address);
});

test("consent link: the two rights, offline access, forced consent, our state, nothing else", () => {
  const { provider, requests } = fakeGoogle([]);
  const url = new URL(provider.authUrl("faux-state-de-43-caracteres"));
  assert.equal(`${url.origin}${url.pathname}`, GOOGLE_AUTH_URL);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: CONFIG.clientId, redirect_uri: CONFIG.redirectUri, response_type: "code",
    scope: `${SCOPE_LIST} ${SCOPE_EVENTS}`, access_type: "offline", prompt: "consent", state: "faux-state-de-43-caracteres",
  });
  assert.ok(!url.href.includes(CONFIG.clientSecret), "le secret du client ne va jamais dans le navigateur");
  assert.equal(requests.length, 0, "construire le lien n'appelle pas Google");
});

test("consent link: same parameter names as the bench's fake function, so the fake screen stays faithful", async () => {
  const fake = createFakeAgenda({ appOrigin: () => "http://127.0.0.1:1", googleOrigin: () => "http://faux-google.supabase.co:2" });
  let answer;
  await fake.handleFunction({ method: "POST" }, { action: "start" }, "compte-du-banc", (status, body) => { answer = body; });
  const benchNames = [...new URL(answer.url).searchParams.keys()].sort();
  const { provider } = fakeGoogle([]);
  assert.deepEqual([...new URL(provider.authUrl("x")).searchParams.keys()].sort(), benchNames);
});

test("code exchange: one POST to the token address, secret in the body, tokens and granted rights returned", async () => {
  const { provider, requests } = fakeGoogle([json(200, { access_token: ACCESS, expires_in: 3599, refresh_token: REFRESH, scope: `${SCOPE_EVENTS} ${SCOPE_LIST}`, token_type: "Bearer" })]);
  assert.deepEqual(await provider.exchangeCode("faux-code-google"), { accessToken: ACCESS, refreshToken: REFRESH, scope: `${SCOPE_EVENTS} ${SCOPE_LIST}` });
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.url, GOOGLE_TOKEN_URL, "rien dans l'adresse");
  assert.equal(req.method, "POST");
  assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual(req.body, { client_id: CONFIG.clientId, client_secret: CONFIG.clientSecret, code: "faux-code-google", grant_type: "authorization_code", redirect_uri: CONFIG.redirectUri });
  assert.equal(req.init.redirect, "error", "aucune redirection suivie");
  assert.ok(req.init.signal instanceof AbortSignal, "délai maximum armé");
});

test("code exchange: a refused code, a missing refresh token or a missing scope are distinct failures", async () => {
  const refused = fakeGoogle([json(400, { error: "invalid_grant", error_description: "Bad Request" })]);
  await assert.rejects(refused.provider.exchangeCode("faux-code-google"), kind("invalid_grant"));
  const noRefresh = fakeGoogle([json(200, { access_token: ACCESS, scope: SCOPE_EVENTS, token_type: "Bearer" })]);
  await assert.rejects(noRefresh.provider.exchangeCode("faux-code-google"), kind("no_refresh_token"));
  const noScope = fakeGoogle([json(200, { access_token: ACCESS, refresh_token: REFRESH })]);
  await assert.rejects(noScope.provider.exchangeCode("faux-code-google"), kind("bad_response"));
  const badClient = fakeGoogle([json(401, { error: "invalid_client" })]);
  await assert.rejects(badClient.provider.exchangeCode("faux-code-google"), kind("config"));
  for (const bad of ["", null, undefined, 12, "x".repeat(2049)]) {
    const none = fakeGoogle([]);
    await assert.rejects(none.provider.exchangeCode(bad), kind("bad_request"));
    assert.equal(none.requests.length, 0, "un code illisible n'est même pas envoyé");
  }
});

test("refresh: a new access token, and a dead refresh token is recognised", async () => {
  const fine = fakeGoogle([json(200, { access_token: ACCESS, expires_in: 3920, scope: SCOPE_EVENTS, token_type: "Bearer" })]);
  assert.deepEqual(await fine.provider.refreshAccessToken(REFRESH), { accessToken: ACCESS, scope: SCOPE_EVENTS });
  const [req] = fine.requests;
  assert.equal(req.url, GOOGLE_TOKEN_URL);
  assert.equal(req.method, "POST");
  assert.deepEqual(req.body, { client_id: CONFIG.clientId, client_secret: CONFIG.clientSecret, refresh_token: REFRESH, grant_type: "refresh_token" });

  const dead = fakeGoogle([json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." })]);
  const err = await dead.provider.refreshAccessToken(REFRESH).then(() => null, (e) => e);
  assert.ok(kind("invalid_grant")(err));
  assert.equal(needsReconnect(err.kind), true);
  assert.equal(isTemporary(err.kind), false);
  // Sans champ scope dans la réponse : pas d'invention.
  const bare = fakeGoogle([json(200, { access_token: ACCESS })]);
  assert.deepEqual(await bare.provider.refreshAccessToken(REFRESH), { accessToken: ACCESS, scope: null });
  const empty = fakeGoogle([json(200, { token_type: "Bearer" })]);
  await assert.rejects(empty.provider.refreshAccessToken(REFRESH), kind("bad_response"));
});

test("calendar list: read with the access token in a header, only the fields needed, pages followed", async () => {
  const { provider, requests } = fakeGoogle([
    json(200, { items: [{ id: "moi@example.test", summary: "moi@example.test", primary: true }], nextPageToken: "page-2" }),
    json(200, { items: [{ id: "sport-invente@group.calendar.example.test", summary: "Sport" }] }),
  ]);
  assert.deepEqual(await provider.listCalendars(ACCESS), [
    { id: "moi@example.test", summary: "moi@example.test", primary: true },
    { id: "sport-invente@group.calendar.example.test", summary: "Sport" },
  ]);
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.equal(`${req.origin}${req.path}`, `${GOOGLE_CALENDAR_API}/users/me/calendarList`);
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, `Bearer ${ACCESS}`);
    assert.ok(!req.url.includes(ACCESS), "jamais de jeton dans l'adresse");
    assert.equal(req.query.fields, "items(id,summary,summaryOverride,primary,deleted),nextPageToken");
    assert.equal(req.query.maxResults, "250");
  }
  assert.equal(requests[0].query.pageToken, undefined);
  assert.equal(requests[1].query.pageToken, "page-2");
});

test("calendar list: never more than 4 pages, whatever Google answers", async () => {
  const endless = Array.from({ length: 10 }, (_, i) => json(200, { items: [{ id: `cal-${i}`, summary: `Agenda ${i}` }], nextPageToken: `page-${i + 2}` }));
  const { provider, requests } = fakeGoogle(endless);
  assert.equal((await provider.listCalendars(ACCESS)).length, 4);
  assert.equal(requests.length, 4);
});

test("events: one read per calendar, recurring events expanded, the window given, only the fields needed", async () => {
  const items = [{ id: "evt-1", status: "confirmed", summary: "Dentiste", start: { dateTime: "2026-11-16T09:00:00+01:00" }, end: { dateTime: "2026-11-16T09:30:00+01:00" } }];
  const { provider, requests } = fakeGoogle([json(200, { items })]);
  const window = { timeMin: "2026-11-15T23:00:00.000Z", timeMax: "2026-11-17T23:00:00.000Z" };
  assert.deepEqual(await provider.listEvents(ACCESS, "famille invente/@group.calendar.example.test", window), { items, truncated: false });
  const [req] = requests;
  assert.equal(req.url.split("?")[0], `${GOOGLE_CALENDAR_API}/calendars/famille%20invente%2F%40group.calendar.example.test/events`);
  assert.equal(req.method, "GET");
  assert.equal(req.headers.authorization, `Bearer ${ACCESS}`);
  assert.deepEqual(req.query, {
    singleEvents: "true", orderBy: "startTime", timeMin: window.timeMin, timeMax: window.timeMax,
    maxAttendees: "1", maxResults: "250",
    // eventType : pour écarter les « lieux de travail » (EXCLUDED_EVENT_TYPES). Pas de
    // paramètre eventTypes : Google renvoie alors tous les types.
    fields: "items(id,status,eventType,summary,start(date,dateTime),end(date,dateTime),attendees(self,responseStatus)),nextPageToken",
  });
  // Ni description, ni lieu, ni adresses des invités : ils ne sont même pas demandés.
  for (const unwanted of ["description", "location", "email", "organizer", "creator", "hangoutLink", "conferenceData"]) assert.ok(!req.query.fields.includes(unwanted), unwanted);
});

test("events: the main calendar is read under the name « primary »; a second page is read, a third is not", async () => {
  const page = (n, more) => json(200, { items: [{ id: `evt-${n}` }], ...(more ? { nextPageToken: `page-${n + 1}` } : {}) });
  const { provider, requests } = fakeGoogle([page(1, true), page(2, true), page(3, true)]);
  const out = await provider.listEvents(ACCESS, PRIMARY_ID, { timeMin: "2026-11-15T23:00:00.000Z", timeMax: "2026-11-17T23:00:00.000Z" });
  assert.deepEqual(out, { items: [{ id: "evt-1" }, { id: "evt-2" }], truncated: true });
  assert.equal(requests.length, 2);
  assert.ok(requests[0].url.startsWith(`${GOOGLE_CALENDAR_API}/calendars/primary/events?`));
  assert.equal(requests[1].query.pageToken, "page-2");
  for (const bad of [{}, { timeMin: "hier", timeMax: "demain" }, { timeMin: "2026-11-17T23:00:00.000Z", timeMax: "2026-11-15T23:00:00.000Z" }, null]) {
    await assert.rejects(provider.listEvents(ACCESS, PRIMARY_ID, bad), kind("bad_request"));
  }
  for (const badId of ["", null, 12, "x".repeat(300)]) {
    await assert.rejects(provider.listEvents(ACCESS, badId, { timeMin: "2026-11-15T23:00:00.000Z", timeMax: "2026-11-17T23:00:00.000Z" }), kind("bad_request"));
  }
  assert.equal(requests.length, 2, "une demande illisible ne part pas");
});

test("Google failures are sorted into kinds the function can act on", async () => {
  const api = (status, body) => classifyGoogleFailure({ endpoint: "api", status, body });
  const reasonBody = (reason) => ({ error: { code: 403, message: "Texte libre de Google", errors: [{ domain: "usageLimits", reason }] } });
  assert.deepEqual(api(401, { error: { code: 401, errors: [{ reason: "authError" }] } }), { kind: "unauthorized", reason: "authError" });
  assert.deepEqual(api(403, reasonBody("rateLimitExceeded")), { kind: "rate_limited", reason: "rateLimitExceeded" });
  assert.deepEqual(api(403, reasonBody("userRateLimitExceeded")), { kind: "rate_limited", reason: "userRateLimitExceeded" });
  assert.deepEqual(api(403, reasonBody("quotaExceeded")), { kind: "rate_limited", reason: "quotaExceeded" });
  assert.deepEqual(api(403, reasonBody("insufficientPermissions")), { kind: "forbidden", reason: "insufficientPermissions" });
  assert.deepEqual(api(403, {}), { kind: "forbidden", reason: null });
  assert.deepEqual(api(404, reasonBody("notFound")), { kind: "not_found", reason: "notFound" });
  assert.deepEqual(api(410, {}), { kind: "not_found", reason: null });
  assert.deepEqual(api(429, reasonBody("rateLimitExceeded")), { kind: "rate_limited", reason: "rateLimitExceeded" });
  assert.deepEqual(api(500, "<html>erreur</html>"), { kind: "unavailable", reason: null });
  assert.deepEqual(api(503, null), { kind: "unavailable", reason: null });
  assert.deepEqual(api(400, {}), { kind: "rejected", reason: null });
  // Une « raison » qui ressemble à du texte libre n'est pas gardée.
  assert.deepEqual(api(403, reasonBody("Rendez-vous chez le dentiste")), { kind: "forbidden", reason: null });

  const token = (status, body) => classifyGoogleFailure({ endpoint: "token", status, body });
  assert.deepEqual(token(400, { error: "invalid_grant" }), { kind: "invalid_grant", reason: "invalid_grant" });
  assert.deepEqual(token(401, { error: "invalid_client" }), { kind: "config", reason: "invalid_client" });
  assert.deepEqual(token(400, { error: "unauthorized_client" }), { kind: "config", reason: "unauthorized_client" });
  assert.deepEqual(token(400, { error: "redirect_uri_mismatch" }), { kind: "config", reason: "redirect_uri_mismatch" });
  assert.deepEqual(token(400, { error: "invalid_request" }), { kind: "rejected", reason: "invalid_request" });
  assert.deepEqual(token(429, {}), { kind: "rate_limited", reason: null });
  assert.deepEqual(token(503, {}), { kind: "unavailable", reason: null });

  // Ce que la fonction en fait : « à reconnecter », ou « réessayer plus tard » (copie locale).
  assert.deepEqual(["invalid_grant", "unauthorized", "forbidden", "not_found", "rate_limited", "unavailable", "timeout", "network", "rejected", "config", "bad_response"].filter(needsReconnect),
    ["invalid_grant", "unauthorized"]);
  assert.deepEqual(["invalid_grant", "unauthorized", "forbidden", "not_found", "rate_limited", "unavailable", "timeout", "network", "rejected", "config", "bad_response"].filter(isTemporary),
    ["rate_limited", "unavailable", "timeout", "network"]);
});

test("Google failures reach the caller with a kind, an HTTP status and a reason, and nothing else", async () => {
  const cases = [
    [json(401, { error: { errors: [{ reason: "authError" }], message: `Jeton ${ACCESS} refusé` } }), "unauthorized", 401],
    [json(403, { error: { errors: [{ reason: "rateLimitExceeded" }] } }), "rate_limited", 403],
    [json(404, { error: { errors: [{ reason: "notFound" }] } }), "not_found", 404],
    [json(429, {}), "rate_limited", 429],
    [json(500, "panne"), "unavailable", 500],
    [json(200, "<html>pas du JSON</html>"), "bad_response", 200],
    [json(200, { items: "pas une liste" }), "bad_response", 200],
    [async () => { throw new TypeError(`fetch failed avec ${ACCESS}`); }, "network", null],
  ];
  for (const [answer, expected, status] of cases) {
    const { provider } = fakeGoogle([answer]);
    const err = await provider.listEvents(ACCESS, PRIMARY_ID, { timeMin: "2026-11-15T23:00:00.000Z", timeMax: "2026-11-17T23:00:00.000Z" }).then(() => null, (e) => e);
    assert.ok(kind(expected)(err), `${expected} attendu, reçu ${err?.kind}`);
    assert.equal(err.httpStatus, status);
    const shown = `${err.message} ${err.stack} ${JSON.stringify(err)} ${JSON.stringify(Object.entries(err))}`;
    for (const secret of [...SECRETS, "Dentiste", "pas du JSON", "panne"]) assert.ok(!shown.includes(secret), `${expected} : « ${secret} » visible`);
    assert.equal(err.cause, undefined);
  }
});

test("a Google call that never answers is cut after the time limit", async () => {
  // Faux Google qui n'obéit qu'au signal d'arrêt…
  const obedient = fakeGoogle([(url, init) => new Promise((_, ko) => init.signal.addEventListener("abort", () => ko(new DOMException("arrêté", "AbortError"))))], { budgetMs: 30 });
  const t0 = Date.now();
  await assert.rejects(obedient.provider.refreshAccessToken(REFRESH), kind("timeout"));
  assert.ok(Date.now() - t0 < 1000);
  // … et un autre qui l'ignore complètement : le délai coupe quand même.
  const deaf = fakeGoogle([() => new Promise(() => {})], { budgetMs: 30 });
  await assert.rejects(deaf.provider.listCalendars(ACCESS), kind("timeout"));
  assert.equal(isTemporary("timeout"), true);
});

// Réponse de Google qui arrive après `ms` millisecondes.
const late = (ms, status, body) => () => new Promise((ok) => setTimeout(() => ok(json(status, body)), ms));

test("one time budget for a whole read: the requests made through withBudget() share it, they do not get it each", async () => {
  // Budget 100 ms, chaque réponse en 60 ms : la première passe, la deuxième
  // finirait à 120 ms et est coupée. Avec 100 ms par demande, les deux passaient.
  const { provider } = fakeGoogle([
    late(60, 200, { access_token: ACCESS, scope: "x" }),
    late(60, 200, { items: [] }),
  ], { budgetMs: 100 });
  const read = provider.withBudget();
  await read.refreshAccessToken(REFRESH);
  await assert.rejects(read.listCalendars(ACCESS), kind("timeout"));
});

test("one time budget: the pages of one list share it too", async () => {
  const { provider } = fakeGoogle([
    late(60, 200, { items: [], nextPageToken: "page-2" }),
    late(60, 200, { items: [] }),
  ], { budgetMs: 100 });
  const window = { timeMin: "2026-11-16T00:00:00Z", timeMax: "2026-11-17T00:00:00Z" };
  await assert.rejects(provider.withBudget().listEvents(ACCESS, "agenda@example.test", window), kind("timeout"));
});

test("one time budget: once spent, no request is even sent; a new withBudget() starts afresh", async () => {
  const google = fakeGoogle([
    () => new Promise(() => {}),
    late(10, 200, { access_token: ACCESS, scope: "x" }),
  ], { budgetMs: 30 });
  const first = google.provider.withBudget();
  await assert.rejects(first.refreshAccessToken(REFRESH), kind("timeout"));
  await assert.rejects(first.listCalendars(ACCESS), kind("timeout"));
  assert.equal(google.requests.length, 1, "rien n'est envoyé une fois le budget épuisé");
  const second = google.provider.withBudget();
  assert.equal((await second.refreshAccessToken(REFRESH)).accessToken, ACCESS);
  assert.equal(second.authUrl("s".repeat(43)), google.provider.authUrl("s".repeat(43)));
});

test("a request cut at its time limit spends the budget, even when the clock still shows 1 ms left (simulated clock)", async () => {
  // Cas réel mesuré : un minuteur de Node part parfois 1 ms avant que Date.now() ait
  // atteint l'échéance. Ici l'horloge simulée le reproduit à coup sûr.
  const clock = fakeClock();
  const google = fakeGoogle([() => new Promise(() => {}), json(200, { items: [] })], { budgetMs: 30, clock });
  const first = google.provider.withBudget();
  const refresh = first.refreshAccessToken(REFRESH);
  await settle();
  assert.equal(google.requests.length, 1);
  assert.deepEqual(clock.pending(), [30], "la demande est coupée au bout du budget entier");
  clock.advance(29); // le minuteur part alors que l'horloge montre encore 1 ms
  clock.fireAll();
  await assert.rejects(refresh, kind("timeout"));
  await assert.rejects(first.listCalendars(ACCESS), kind("timeout"));
  assert.equal(google.requests.length, 1, "rien n'est envoyé une fois le budget coupé");
  assert.deepEqual(clock.pending(), [], "aucun minuteur laissé en route");
  // Un autre appel de la fonction (nouveau budget) repart normalement.
  assert.deepEqual(await google.provider.withBudget().listCalendars(ACCESS), []);
  assert.equal(google.requests.length, 2);
});

test("the budget is shared: the clock alone, without any timer, also stops new requests once it is over (simulated clock)", async () => {
  const clock = fakeClock();
  const google = fakeGoogle([json(200, { access_token: ACCESS, scope: "x" })], { budgetMs: 30, clock });
  const budget = google.provider.withBudget();
  await budget.refreshAccessToken(REFRESH);
  clock.advance(30);
  await assert.rejects(budget.listCalendars(ACCESS), kind("timeout"));
  assert.equal(google.requests.length, 1);
});

test("revocation: the token goes in the body of one POST; only a 200 counts as revoked", async () => {
  const fine = fakeGoogle([json(200, {})]);
  assert.equal(await fine.provider.revoke(REFRESH), true);
  const [req] = fine.requests;
  assert.equal(req.url, GOOGLE_REVOKE_URL, "jamais de jeton dans l'adresse");
  assert.equal(req.method, "POST");
  assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual(req.body, { token: REFRESH });
  assert.equal((await fakeGoogle([json(400, { error: "invalid_token" })]).provider.revoke(REFRESH)), false);
  assert.equal((await fakeGoogle([json(200, "")]).provider.revoke(REFRESH)), true, "corps vide accepté");
  await assert.rejects(fakeGoogle([json(503, "")]).provider.revoke(REFRESH), kind("unavailable"));
  await assert.rejects(fakeGoogle([() => new Promise(() => {})], { budgetMs: 30 }).provider.revoke(REFRESH), kind("timeout"));
  const none = fakeGoogle([]);
  for (const bad of ["", null, undefined, 12]) await assert.rejects(none.provider.revoke(bad), kind("bad_request"));
  assert.equal(none.requests.length, 0);
});

test("every request goes to Google over https, to one of the three known hosts, with secrets only where they belong", async () => {
  const { provider, requests } = fakeGoogle([
    json(200, { access_token: ACCESS, refresh_token: REFRESH, scope: SCOPE_EVENTS }), json(200, { access_token: ACCESS, scope: SCOPE_EVENTS }),
    json(200, { items: [] }), json(200, { items: [] }), json(200, {}),
  ]);
  await provider.exchangeCode("faux-code-google");
  await provider.refreshAccessToken(REFRESH);
  await provider.listCalendars(ACCESS);
  await provider.listEvents(ACCESS, PRIMARY_ID, { timeMin: "2026-11-15T23:00:00.000Z", timeMax: "2026-11-17T23:00:00.000Z" });
  await provider.revoke(REFRESH);
  assert.equal(requests.length, 5);
  assert.deepEqual([...new Set(requests.map((r) => r.origin))].sort(), ["https://oauth2.googleapis.com", "https://www.googleapis.com"]);
  for (const req of requests) {
    for (const secret of SECRETS) assert.ok(!req.url.includes(secret), `« ${secret} » dans une adresse`);
    assert.equal(req.init.redirect, "error");
    assert.ok(req.init.signal instanceof AbortSignal);
    if (req.origin === "https://www.googleapis.com") assert.equal(req.body, null, "le secret du client ne va jamais à l'API Agenda");
  }
});

test("the provider refuses to start without its three settings or with a return address that is not https", () => {
  const fetchFn = async () => json(200, {});
  assert.throws(() => createGoogleProvider({ ...CONFIG, fetchFn, clientId: "" }), /clientId/);
  assert.throws(() => createGoogleProvider({ ...CONFIG, fetchFn, clientSecret: undefined }), /clientSecret/);
  assert.throws(() => createGoogleProvider({ ...CONFIG, fetchFn, redirectUri: "http://app.example.test/agenda-retour.html" }), /redirectUri/);
  assert.throws(() => createGoogleProvider({ ...CONFIG, fetchFn, redirectUri: "pas une adresse" }), /redirectUri/);
  assert.throws(() => createGoogleProvider({ ...CONFIG }), /fetchFn/);
  // Les messages de refus ne répètent pas le secret.
  try { createGoogleProvider({ ...CONFIG, fetchFn, redirectUri: `http://x/${CONFIG.clientSecret}` }); assert.fail(); } catch (err) { assert.ok(!err.message.includes(CONFIG.clientSecret)); }
});
