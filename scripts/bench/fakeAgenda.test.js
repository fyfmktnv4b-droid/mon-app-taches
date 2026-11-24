import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServers } from "./fakeSupabase.js";
import { AGENDA_RETURN_PATH, GOOGLE_AUTH_PATH, SCOPE_EVENTS, SCOPE_LIST } from "./fakeGoogle.js";
import { isPlausibleState } from "../../supabase/functions/agenda/agendaServerLogic.js";

// Fausse fonction serveur « agenda » et faux écran d'accord Google du banc,
// testés avec de simples requêtes Node (sans Chrome). Le contrat d'échange
// (actions, réponses, codes d'erreur) est décrit en tête de fakeAgenda.js.

function call(port, { host, method = "GET", path = "/", headers = {}, body }) {
  return new Promise((done, fail) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* texte brut */ }
        done({ status: res.statusCode, text, json, location: res.headers.location ?? null, headers: res.headers });
      });
    });
    req.on("error", fail);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServers(fn) {
  const fake = await startServers();
  try { await fn(fake); } finally { await fake.close(); }
}

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const shift = (date, days) => {
  const [y, m, d] = date.split("-").map(Number);
  return localDate(new Date(y, m - 1, d + days));
};

// Un utilisateur connecté et ses appels à la fonction agenda.
async function signedIn(fake, email = "a@example.test") {
  const user = fake.seedUser({ email, password: "pw" });
  const host = `x.supabase.co:${fake.ports.api}`;
  const login = await call(fake.ports.api, { host, method: "POST", path: "/auth/v1/token?grant_type=password", body: { email, password: "pw" } });
  const token = login.json.access_token;
  const agenda = (body, headers = { authorization: `Bearer ${token}` }) =>
    call(fake.ports.api, { host, method: "POST", path: "/functions/v1/agenda", headers: { "content-type": "application/json", ...headers }, body });
  return { user, agenda };
}

// Suit le lien d'accord jusqu'au faux Google, comme le ferait le navigateur.
async function consent(fake, url) {
  const u = new URL(url);
  return call(fake.ports.api, { host: u.host, path: `${u.pathname}${u.search}` });
}

async function linkThroughGoogle(fake, agenda, consentMode = "full") {
  fake.agenda.setConsent(consentMode);
  const start = await agenda({ action: "start" });
  const google = await consent(fake, start.json.url);
  const back = new URL(google.location);
  return { start, google, back, finish: await agenda({ action: "finish", code: back.searchParams.get("code"), state: back.searchParams.get("state") }) };
}

test("the agenda function refuses a call without a user session (anon key alone)", () => withServers(async (fake) => {
  const { agenda } = await signedIn(fake);
  const none = await agenda({ action: "status" }, {});
  const anonOnly = await agenda({ action: "status" }, { authorization: "Bearer sb_publishable_cle-du-banc", apikey: "sb_publishable_cle-du-banc" });
  assert.deepEqual([none.status, anonOnly.status], [401, 401]);
  assert.deepEqual(fake.agenda.calls.map((c) => [c.action, c.userId]), [["status", null], ["status", null]]);
}));

test("start gives a consent link on the fake Google, with a state and the app's return page", () => withServers(async (fake) => {
  const { agenda } = await signedIn(fake);
  const start = await agenda({ action: "start" });
  assert.equal(start.status, 200);
  const url = new URL(start.json.url);
  assert.equal(url.origin, `http://faux-google.supabase.co:${fake.ports.api}`);
  assert.equal(url.pathname, GOOGLE_AUTH_PATH);
  assert.equal(url.searchParams.get("redirect_uri"), `${fake.appOrigin}${AGENDA_RETURN_PATH}`);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.deepEqual(url.searchParams.get("scope").split(" ").sort(), [SCOPE_EVENTS, SCOPE_LIST].sort());
  // Même forme que le vrai serveur : sinon la page de retour de l'app le refuse.
  assert.ok(isPlausibleState(url.searchParams.get("state")), "state au format du vrai serveur (43 caractères base64url)");
}));

test("full consent: link, status, then the same code and state are refused a second time", () => withServers(async (fake) => {
  const { user, agenda } = await signedIn(fake);
  const { google, back, finish } = await linkThroughGoogle(fake, agenda);
  assert.equal(google.status, 302);
  assert.equal(`${back.origin}${back.pathname}`, `${fake.appOrigin}${AGENDA_RETURN_PATH}`);
  assert.equal(finish.status, 200);
  assert.deepEqual(finish.json, { linked: true, status: "active", calendarList: true });
  // status : ce que sait la base, sans les noms des agendas.
  const status = await agenda({ action: "status" });
  assert.deepEqual(status.json, { linked: true, status: "active", calendarList: true, selected: ["principal"] });
  // Les noms : seulement par « calendars » sans choix (écran « Choix des agendas »).
  const list = await agenda({ action: "calendars" });
  assert.equal(list.json.calendarList, true);
  assert.deepEqual(list.json.calendars.map((c) => [c.id, c.summary, c.primary, c.selected]), [["principal", "Agenda principal", true, true], ["sport", "Sport", false, false]]);
  const replay = await agenda({ action: "finish", code: back.searchParams.get("code"), state: back.searchParams.get("state") });
  assert.deepEqual([replay.status, replay.json.error], [400, "bad_state"]);
  assert.equal(fake.agenda.connection(user.id).status, "active");
  assert.equal(fake.agenda.googleHits.length, 1);
}));

test("partial consent, calendar list refused: linked to the main agenda only", () => withServers(async (fake) => {
  const { agenda } = await signedIn(fake);
  const { finish } = await linkThroughGoogle(fake, agenda, "partial-list");
  assert.deepEqual(finish.json, { linked: true, status: "active", calendarList: false });
  const status = await agenda({ action: "status" });
  assert.deepEqual(status.json, { linked: true, status: "active", calendarList: false, selected: ["principal"] });
  const list = await agenda({ action: "calendars" });
  assert.deepEqual([list.json.calendarList, list.json.calendars.map((c) => c.id)], [false, ["principal"]]);
}));

test("partial consent, events refused: nothing is linked", () => withServers(async (fake) => {
  const { user, agenda } = await signedIn(fake);
  const { finish } = await linkThroughGoogle(fake, agenda, "partial-events");
  assert.deepEqual([finish.status, finish.json.error], [400, "events_scope_refused"]);
  assert.equal(fake.agenda.connection(user.id), null);
  assert.deepEqual((await agenda({ action: "status" })).json, { linked: false });
}));

test("access_denied: the return carries the error and the state, and no code", () => withServers(async (fake) => {
  const { agenda } = await signedIn(fake);
  fake.agenda.setConsent("denied");
  const start = await agenda({ action: "start" });
  const google = await consent(fake, start.json.url);
  const back = new URL(google.location);
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("state"), new URL(start.json.url).searchParams.get("state"));
  assert.equal(back.searchParams.has("code"), false);
}));

test("bad state, expired state, state of another account: refused, nothing linked", () => withServers(async (fake) => {
  const a = await signedIn(fake, "a@example.test");
  const { finish } = await linkThroughGoogle(fake, a.agenda, "bad-state");
  assert.deepEqual([finish.status, finish.json.error], [400, "bad_state"]);

  fake.agenda.setConsent("full");
  const start = await a.agenda({ action: "start" });
  const back = new URL((await consent(fake, start.json.url)).location);
  fake.agenda.expireStates();
  const late = await a.agenda({ action: "finish", code: back.searchParams.get("code"), state: back.searchParams.get("state") });
  assert.deepEqual([late.status, late.json.error], [400, "state_expired"]);

  const b = await signedIn(fake, "b@example.test");
  const start2 = await a.agenda({ action: "start" });
  const back2 = new URL((await consent(fake, start2.json.url)).location);
  const stolen = await b.agenda({ action: "finish", code: back2.searchParams.get("code"), state: back2.searchParams.get("state") });
  assert.deepEqual([stolen.status, stolen.json.error], [400, "bad_state"]);
  assert.equal(fake.agenda.connection(a.user.id), null);
  assert.equal(fake.agenda.connection(b.user.id), null);
}));

test("the fake Google refuses a return address other than the app's return page", () => withServers(async (fake) => {
  const { agenda } = await signedIn(fake);
  const url = new URL((await agenda({ action: "start" })).json.url);
  url.searchParams.set("redirect_uri", `${fake.appOrigin}/index.html`);
  const google = await consent(fake, url.href);
  assert.deepEqual([google.status, google.location], [400, null]);
  assert.match(google.text, /redirect_uri_mismatch/);
}));

test("events: today and tomorrow only, selected calendars only, sorted; other days refused", () => withServers(async (fake) => {
  const { user, agenda } = await signedIn(fake);
  fake.agenda.link(user.id);
  fake.agenda.setEvents(user.id, [
    { id: "e2", calendarId: "principal", day: 0, start: "14:30", end: "15:00", title: "Dentiste" },
    { id: "e1", calendarId: "principal", day: 0, start: "09:00", end: "09:30", title: "Café" },
    { id: "e3", calendarId: "sport", day: 0, start: "18:00", end: "19:00", title: "Piscine" },
    { id: "e4", calendarId: "principal", day: 1, start: "08:00", end: "08:15", title: "Train" },
  ]);
  const today = localDate();
  const res = await agenda({ action: "events", localDate: today, timeZone: "Europe/Paris" });
  assert.equal(res.status, 200);
  assert.equal(res.json.linked, true);
  assert.equal(res.json.status, "active");
  assert.ok(!Number.isNaN(Date.parse(res.json.fetchedAt)));
  assert.deepEqual(Object.keys(res.json.days), [today, shift(today, 1)]);
  assert.deepEqual(res.json.days[today].map((e) => e.title), ["Café", "Dentiste"]);
  assert.deepEqual(res.json.days[shift(today, 1)].map((e) => [e.id, e.start, e.end, e.calendarId]), [["e4", "08:00", "08:15", "principal"]]);

  const chose = await agenda({ action: "calendars", selected: ["principal", "sport"] });
  assert.equal(chose.status, 200);
  const both = await agenda({ action: "events", localDate: today, timeZone: "Europe/Paris" });
  assert.deepEqual(both.json.days[today].map((e) => e.title), ["Café", "Dentiste", "Piscine"]);

  for (const bad of [shift(today, 3), shift(today, -3), "demain", undefined]) {
    const refused = await agenda({ action: "events", localDate: bad, timeZone: "Europe/Paris" });
    assert.deepEqual([refused.status, refused.json.error], [400, "bad_date"], String(bad));
  }
}));

test("events when not linked, or with a dead token; unlink forgets everything", () => withServers(async (fake) => {
  const { user, agenda } = await signedIn(fake);
  const today = localDate();
  assert.deepEqual((await agenda({ action: "events", localDate: today, timeZone: "Europe/Paris" })).json, { linked: false });
  fake.agenda.link(user.id);
  fake.agenda.killToken(user.id);
  assert.deepEqual((await agenda({ action: "events", localDate: today, timeZone: "Europe/Paris" })).json, { linked: true, status: "needs_reconnect" });
  // À reconnecter : status le dit (la base le sait) et garde le choix ; la liste
  // des agendas n'est plus lisible (plus de jeton), le choix ne se change plus.
  const dead = await agenda({ action: "status" });
  assert.deepEqual(dead.json, { linked: true, status: "needs_reconnect", calendarList: true, selected: ["principal"] });
  const list = await agenda({ action: "calendars" });
  assert.deepEqual([list.status, list.json], [409, { error: "needs_reconnect" }]);
  const choice = await agenda({ action: "calendars", selected: ["principal"] });
  assert.deepEqual([choice.status, choice.json], [409, { error: "needs_reconnect" }]);
  // Jeton déjà mort : rien à révoquer chez Google, donc revoked = true.
  assert.deepEqual((await agenda({ action: "unlink" })).json, { linked: false, revoked: true });
  assert.equal(fake.agenda.connection(user.id), null);
  assert.deepEqual((await agenda({ action: "status" })).json, { linked: false });
}));

test("reconnecting keeps the chosen calendars that still exist", () => withServers(async (fake) => {
  const { user, agenda } = await signedIn(fake);
  fake.agenda.link(user.id, { selected: ["principal", "sport"] });
  fake.agenda.killToken(user.id);
  const { finish } = await linkThroughGoogle(fake, agenda);
  assert.equal(finish.json.status, "active");
  const status = await agenda({ action: "status" });
  assert.deepEqual(status.json.selected, ["principal", "sport"]);
}));

test("calendars: refused when not linked or when the choice is not a list", () => withServers(async (fake) => {
  const { user, agenda } = await signedIn(fake);
  assert.deepEqual([(await agenda({ action: "calendars", selected: ["principal"] })).status], [409]);
  const unlinkedList = await agenda({ action: "calendars" });
  assert.deepEqual([unlinkedList.status, unlinkedList.json], [409, { error: "not_linked" }]);
  fake.agenda.link(user.id);
  for (const wrong of ["principal", null]) {
    const bad = await agenda({ action: "calendars", selected: wrong });
    assert.deepEqual([bad.status, bad.json.error], [400, "bad_calendars"], String(wrong));
  }
  const unknown = await agenda({ action: "calendars", selected: ["principal", "inconnu"] });
  assert.deepEqual(unknown.json, { ok: true, selected: ["principal"] });
}));

test("an unknown action is refused", () => withServers(async (fake) => {
  const { agenda } = await signedIn(fake);
  const res = await agenda({ action: "tout-effacer" });
  assert.deepEqual([res.status, res.json.error], [400, "bad_action"]);
}));

test("failure modes of the agenda function only: error, hang, cut, slow; Supabase itself keeps answering", () => withServers(async (fake) => {
  const { agenda } = await signedIn(fake);
  const host = `x.supabase.co:${fake.ports.api}`;
  fake.agenda.setMode("error");
  assert.equal((await agenda({ action: "status" })).status, 500);
  fake.agenda.setMode("hang");
  const outcome = await Promise.race([agenda({ action: "status" }), new Promise((ok) => setTimeout(() => ok("silence"), 300))]);
  assert.equal(outcome, "silence");
  assert.equal((await call(fake.ports.api, { host, path: "/auth/v1/user" })).status, 401, "Supabase answers while the agenda hangs");
  fake.agenda.setMode("down");
  await assert.rejects(agenda({ action: "status" }));
  fake.agenda.setMode("online");
  fake.agenda.setDelay(200);
  const t0 = Date.now();
  assert.equal((await agenda({ action: "status" })).status, 200);
  assert.ok(Date.now() - t0 >= 190, "slow mode waits before answering");
  assert.throws(() => fake.agenda.setMode("lent"), /mode/);
  // Chaque appel est noté, même ceux qui n'ont pas eu de réponse.
  assert.equal(fake.agenda.callsOf("status").length, 4);
}));

test("unlink answers revoked: true when Google confirms, false when it does not; the link is forgotten either way", () => withServers(async (fake) => {
  const { user, agenda } = await signedIn(fake);
  fake.agenda.link(user.id);
  assert.deepEqual((await agenda({ action: "unlink" })).json, { linked: false, revoked: true });
  fake.agenda.link(user.id);
  fake.agenda.failRevocation();
  assert.deepEqual((await agenda({ action: "unlink" })).json, { linked: false, revoked: false });
  assert.equal(fake.agenda.connection(user.id), null);
  // Sans lien : rien à révoquer.
  assert.deepEqual((await agenda({ action: "unlink" })).json, { linked: false, revoked: true });
  fake.agenda.reset();
  fake.agenda.link(user.id);
  assert.deepEqual((await agenda({ action: "unlink" })).json, { linked: false, revoked: true });
}));

test("rate limit: a refused read answers 429 too_many_requests with a Retry-After header in seconds", () => withServers(async (fake) => {
  const { user, agenda } = await signedIn(fake);
  const today = localDate();
  const read = (day = today) => agenda({ action: "events", localDate: day, timeZone: "Europe/Paris" });
  fake.agenda.setRateLimit("events", 37);
  // La limite ne concerne qu'un compte lié et actif : les autres réponses passent avant.
  assert.deepEqual((await read()).json, { linked: false });
  fake.agenda.link(user.id);
  const refused = await read();
  assert.deepEqual([refused.status, refused.json, refused.headers["retry-after"]], [429, { error: "too_many_requests" }, "37"]);
  // La page doit pouvoir lire l'en-tête (il n'est pas dans la liste lisible par défaut).
  assert.match(refused.headers["access-control-expose-headers"] ?? "", /\*|retry-after/i);
  assert.equal((await read(shift(today, 5))).json.error, "bad_date");
  assert.equal((await agenda({ action: "status" })).json.status, "active");
  fake.agenda.killToken(user.id);
  assert.deepEqual((await read()).json, { linked: true, status: "needs_reconnect" });
  fake.agenda.link(user.id);
  fake.agenda.setRateLimit("events", null);
  const ok = await read();
  assert.deepEqual([ok.status, ok.json.status, ok.headers["retry-after"]], [200, "active", undefined]);
}));

test("rate limit: a refused link answers 429 before any state is made; reset lifts the limits", () => withServers(async (fake) => {
  const { agenda } = await signedIn(fake);
  fake.agenda.setRateLimit("start", 1800);
  const refused = await agenda({ action: "start" });
  assert.deepEqual([refused.status, refused.json, refused.headers["retry-after"]], [429, { error: "too_many_requests" }, "1800"]);
  assert.equal(fake.agenda.googleHits.length, 0);
  assert.throws(() => fake.agenda.setRateLimit("unlink", 5), /action/);
  assert.throws(() => fake.agenda.setRateLimit("events", 0.5), /secondes/);
  fake.agenda.reset();
  const { agenda: again } = await signedIn(fake, "b@example.test");
  assert.equal((await again({ action: "start" })).status, 200);
}));
