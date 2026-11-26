import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAgendaReads } from "./agendaReads.js";
import { REFRESH_AFTER_MS } from "./agendaLogic.js";

// Lectures de l'agenda pour le bandeau « Aujourd'hui dans l'agenda »
// (agendaReads.js) : copie locale à l'arrivée, une lecture à la fois, jamais
// en rafale, réponse appliquée sur place, jour choisi à l'arrivée et au
// dépliage seulement. Aucun réseau, aucun navigateur : une fausse fonction,
// une fausse copie locale, une fausse horloge.

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ZONE = "Europe/Paris";
const TODAY = "2026-11-24";
const TOMORROW = "2026-11-25";
const T0 = Date.parse("2026-11-24T09:00:00.000Z"); // 10:00 à Paris
const at = (hhmm) => Date.parse(`2026-11-24T${hhmm}:00.000+01:00`); // heure de Paris
const MIN = 60 * 1000;

const ok = (body, extra = {}) => ({ status: 200, body, retryAfter: null, ...extra });
const DAYS = {
  [TODAY]: [
    { id: "e2", calendarId: "principal", start: "14:30", end: "15:00", title: "Dentiste" },
    { id: "e1", calendarId: "principal", start: "09:00", end: "09:30", title: "Café" },
  ],
  [TOMORROW]: [{ id: "e3", calendarId: "principal", start: "08:00", end: "08:15", title: "Train" }],
};
const READ_OK = ok({ linked: true, status: "active", fetchedAt: "2026-11-24T09:00:05.000Z", days: { ...DAYS, [TODAY]: [...DAYS[TODAY], { id: "e4", calendarId: "principal", start: "16:00", end: "16:30", title: "Banque" }] } });
// Copie locale lue à 08:12 (Paris) : deux événements aujourd'hui, un demain.
const ROW = { status: "active", calendarList: true, selectedCount: 2, fetchedAt: "2026-11-24T07:12:00.000Z", days: DAYS };
const ROW_NO_COPY = { status: "active", calendarList: true, selectedCount: 1, fetchedAt: null, days: null };

// Fausse fonction : `answers.events` est une réponse, une fonction () -> réponse,
// « hold » (réponse donnée plus tard par le test, via held) ou « throw ».
function fakeApi(answers = {}) {
  const calls = [];
  const held = [];
  return {
    calls,
    held,
    call: async (action, params = {}, { userId } = {}) => {
      calls.push({ action, params, userId });
      const answer = answers[action];
      if (answer === "hold") return new Promise((resolve) => held.push({ action, resolve }));
      if (answer === "throw") throw new Error("panne imprévue");
      if (typeof answer === "function") return answer(params);
      return answer ?? READ_OK;
    },
  };
}

// Fausse copie locale (storage.js) : une ligne par compte.
function fakeCache(rows = {}, { failRead = false, failSave = false, holdRead = false } = {}) {
  const data = { ...rows };
  const reads = [];
  const savedReads = [];
  const savedLinks = [];
  const heldReads = [];
  let cleared = 0;
  return {
    data,
    savedReads,
    savedLinks,
    heldReads,
    reads,
    cleared: () => cleared,
    failRead,
    read: async (userId) => {
      reads.push(userId);
      if (holdRead) return new Promise((resolve) => heldReads.push(() => resolve(data[userId] ?? null)));
      if (failRead) throw new Error("base locale indisponible");
      return data[userId] ?? null;
    },
    saveRead: async (userId, read) => {
      if (failSave) throw new Error("base locale pleine");
      savedReads.push({ userId, read });
      data[userId] = { ...(data[userId] ?? {}), status: "active", ...read };
    },
    saveLink: async (userId, link) => {
      if (failSave) throw new Error("base locale pleine");
      savedLinks.push({ userId, link });
      data[userId] = { ...(data[userId] ?? {}), ...link };
    },
    clear: async () => { cleared += 1; for (const k of Object.keys(data)) delete data[k]; },
  };
}

function setup({ answers, rows = { [USER]: ROW }, cache = fakeCache(rows), now = T0, online = true } = {}) {
  const api = fakeApi(answers);
  const clock = { now, online };
  let changes = 0;
  const reads = createAgendaReads({
    api, cache,
    now: () => new Date(clock.now),
    timeZone: () => ZONE,
    isOnline: () => clock.online,
    onChange: () => { changes += 1; },
  });
  return { reads, api, cache, clock, changes: () => changes, events: () => api.calls.filter((c) => c.action === "events") };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const titles = (view) => view.events.map((e) => e.title);

// --- Pas de lien : rien du tout ------------------------------------------------------------------

test("no local copy (not linked on this device): no banner and no call, whatever the trigger", async () => {
  const { reads, api } = setup({ rows: {} });
  await reads.arrive(USER);
  for (const trigger of ["enter", "arrive", "foreground"]) await reads.refresh(USER, trigger);
  assert.equal(api.calls.length, 0);
  assert.equal(reads.view().visible, false);
});

test("before the first arrival: nothing to show, and a refresh makes no call", async () => {
  const { reads, api } = setup();
  assert.equal(reads.view().visible, false);
  await reads.refresh(USER, "enter");
  assert.equal(api.calls.length, 0, "jamais d'appel sans copie lue pour ce compte");
});

// --- Arrivée : la copie locale, sans réseau ----------------------------------------------------------

test("arrival: the local copy alone draws the banner (count and « copie de HH:MM »), no call", async () => {
  const { reads, api } = setup();
  await reads.arrive(USER);
  const view = reads.view();
  assert.equal(api.calls.length, 0, "l'arrivée ne lit que la copie locale");
  assert.equal(view.visible, true);
  assert.equal(view.summary, "Aujourd'hui dans l'agenda · 2");
  assert.equal(view.copy, "copie de 08:12");
  assert.equal(view.expanded, false);
  assert.deepEqual(titles(view), ["Café", "Dentiste"], "triés par heure");
});

test("arrival reads the copy of THIS account only", async () => {
  const { reads, cache } = setup({ rows: { [OTHER]: ROW } });
  await reads.arrive(USER);
  assert.deepEqual(cache.reads, [USER]);
  assert.equal(reads.view().visible, false);
});

test("a linked device with no read yet: the line without a number, « pas encore lu »", async () => {
  const { reads } = setup({ rows: { [USER]: ROW_NO_COPY } });
  await reads.arrive(USER);
  const view = reads.view();
  assert.equal(view.summary, "Aujourd'hui dans l'agenda", "jamais « aucun » sans savoir");
  assert.equal(view.copy, "");
  assert.equal(view.note, "Agenda pas encore lu.");
});

test("a copy that does not hold the day shown counts as no copy (never « aucun »)", async () => {
  const old = { ...ROW, fetchedAt: "2026-11-22T07:00:00.000Z", days: { "2026-11-22": [], "2026-11-23": [] } };
  const { reads } = setup({ rows: { [USER]: old } });
  await reads.arrive(USER);
  assert.equal(reads.view().summary, "Aujourd'hui dans l'agenda");
  assert.equal(reads.view().emptyDay, false);
});

test("arrival never fails, even if the local copy cannot be read", async () => {
  const { reads, api } = setup({ cache: fakeCache({ [USER]: ROW }, { failRead: true }) });
  await assert.doesNotReject(reads.arrive(USER));
  await assert.doesNotReject(reads.refresh(USER, "enter"));
  assert.equal(api.calls.length, 0, "rien de su sur le lien : aucun appel");
});

test("a later arrival whose copy cannot be read keeps what was already known", async () => {
  const cache = fakeCache({ [USER]: ROW });
  const { reads } = setup({ cache });
  await reads.arrive(USER);
  cache.read = async () => { throw new Error("base locale indisponible"); };
  await reads.arrive(USER);
  assert.equal(reads.view().summary, "Aujourd'hui dans l'agenda · 2");
});

test("arrival after « Délier » in Settings (copy gone): the banner disappears", async () => {
  const cache = fakeCache({ [USER]: ROW });
  const { reads } = setup({ cache });
  await reads.arrive(USER);
  await cache.clear();
  await reads.arrive(USER);
  assert.equal(reads.view().visible, false);
});

// --- Lecture : une à la fois, après le dessin ------------------------------------------------------

test("entry: one « events » call, with today's local date and the time zone, for this account", async () => {
  const { reads, events } = setup();
  await reads.arrive(USER);
  await reads.refresh(USER, "enter");
  assert.deepEqual(events(), [{ action: "events", params: { localDate: TODAY, timeZone: ZONE }, userId: USER }]);
});

test("a successful read: copy saved, « copie de… » gone, the count updated in place", async () => {
  const { reads, cache } = setup();
  await reads.arrive(USER);
  await reads.refresh(USER, "enter");
  assert.deepEqual(cache.savedReads, [{ userId: USER, read: { fetchedAt: READ_OK.body.fetchedAt, days: READ_OK.body.days } }]);
  const view = reads.view();
  assert.equal(view.summary, "Aujourd'hui dans l'agenda · 3");
  assert.equal(view.copy, "");
  assert.equal(view.note, "");
});

test("a successful read is shown even if the local copy cannot be saved", async () => {
  const { reads } = setup({ cache: fakeCache({ [USER]: ROW }, { failSave: true }) });
  await reads.arrive(USER);
  await assert.doesNotReject(reads.refresh(USER, "enter"));
  assert.equal(reads.view().summary, "Aujourd'hui dans l'agenda · 3");
});

test("refresh returns as soon as it is called; its promise ends with the read (the app never awaits it)", async () => {
  const { reads, api } = setup({ answers: { events: "hold" } });
  await reads.arrive(USER);
  const started = reads.refresh(USER, "enter");
  assert.equal(await Promise.race([started.then(() => "done"), flush().then(() => "waiting")]), "waiting", "la promesse suit la lecture, pour les tests");
  assert.equal(api.held.length, 1);
  api.held[0].resolve(READ_OK);
  await started;
});

test("never two reads at once: a second trigger during a read makes no call", async () => {
  const { reads, api, clock, events } = setup({ answers: { events: "hold" } });
  await reads.arrive(USER);
  const first = reads.refresh(USER, "enter");
  await flush();
  clock.now += 10 * MIN;
  const others = [reads.refresh(USER, "enter"), reads.refresh(USER, "foreground")];
  await reads.arrive(USER);
  others.push(reads.refresh(USER, "arrive"));
  await flush();
  assert.equal(events().length, 1);
  api.held.forEach((h) => h.resolve(READ_OK)); // même si un second appel était parti, le test se termine
  await Promise.all([first, ...others]);
});

test("two triggers at the same moment, before the copy is even read: one call", async () => {
  const cache = fakeCache({ [USER]: ROW }, { holdRead: true });
  const { reads, events } = setup({ cache });
  const arrival = reads.arrive(USER);
  const a = reads.refresh(USER, "enter");
  const b = reads.refresh(USER, "arrive");
  await flush();
  cache.heldReads.forEach((resolve) => resolve());
  await Promise.all([arrival, a, b]);
  assert.equal(events().length, 1);
});

test("a refresh waits for the copy of the arrival: a slow local copy still leads to one read", async () => {
  const cache = fakeCache({ [USER]: ROW }, { holdRead: true });
  const { reads, events } = setup({ cache });
  const arrival = reads.arrive(USER);
  const refresh = reads.refresh(USER, "enter");
  await flush();
  assert.equal(events().length, 0, "le lien n'est pas encore su");
  cache.heldReads.forEach((resolve) => resolve());
  await Promise.all([arrival, refresh]);
  assert.equal(events().length, 1);
});

test("a refresh for another account than the copy read makes no call", async () => {
  const { reads, api } = setup();
  await reads.arrive(USER);
  await reads.refresh(OTHER, "enter");
  assert.equal(api.calls.length, 0);
});

test("a read that throws is a lost read: no exception, the copy stays", async () => {
  const { reads } = setup({ answers: { events: "throw" } });
  await reads.arrive(USER);
  await assert.doesNotReject(reads.refresh(USER, "enter"));
  assert.equal(reads.view().copy, "copie de 08:12");
});

// --- Quand relire ----------------------------------------------------------------------------------

test("foreground: no read within 5 min of the last one, one read after", async () => {
  const { reads, clock, events } = setup();
  await reads.arrive(USER);
  await reads.refresh(USER, "enter");
  clock.now += REFRESH_AFTER_MS;
  await reads.refresh(USER, "foreground");
  assert.equal(events().length, 1, "5 min tout juste : pas encore");
  clock.now += 1;
  await reads.refresh(USER, "foreground");
  assert.equal(events().length, 2);
});

test("arrival on « Aujourd'hui » (Q1): a read if never read this session, none within 5 min, one after", async () => {
  const { reads, clock, events } = setup();
  await reads.arrive(USER);
  await reads.refresh(USER, "arrive");
  assert.equal(events().length, 1, "jamais lu dans la session : une lecture");
  clock.now += 2 * MIN;
  await reads.arrive(USER);
  await reads.refresh(USER, "arrive");
  assert.equal(events().length, 1, "lu il y a 2 min : rien");
  clock.now += 4 * MIN;
  await reads.arrive(USER);
  await reads.refresh(USER, "arrive");
  assert.equal(events().length, 2, "plus de 5 min : une lecture");
});

test("the read time is taken at departure: a failed read is not retried within 5 min, except at entry", async () => {
  const { reads, clock, events } = setup({ answers: { events: ok({ error: "google_unavailable" }, { status: 503 }) } });
  await reads.arrive(USER);
  await reads.refresh(USER, "enter");
  clock.now += MIN;
  await reads.refresh(USER, "foreground");
  await reads.refresh(USER, "arrive");
  assert.equal(events().length, 1, "pas de rafale après un échec");
  await reads.refresh(USER, "enter");
  assert.equal(events().length, 2, "une nouvelle entrée relit");
});

test("an unknown trigger makes no call", async () => {
  const { reads, api } = setup();
  await reads.arrive(USER);
  await reads.refresh(USER, "redraw");
  assert.equal(api.calls.length, 0);
});

test("offline: no call; with a copy, the copy and its time; without, the neutral note", async () => {
  const withCopy = setup({ online: false });
  await withCopy.reads.arrive(USER);
  await withCopy.reads.refresh(USER, "enter");
  assert.equal(withCopy.api.calls.length, 0);
  assert.equal(withCopy.reads.view().summary, "Aujourd'hui dans l'agenda · 2");
  assert.equal(withCopy.reads.view().copy, "copie de 08:12");

  const without = setup({ online: false, rows: { [USER]: ROW_NO_COPY } });
  await without.reads.arrive(USER);
  await without.reads.refresh(USER, "enter");
  assert.equal(without.api.calls.length, 0);
  assert.equal(without.reads.view().note, "Pas de réseau : l'agenda n'est pas disponible pour l'instant.");
});

// --- Limite du serveur (429) --------------------------------------------------------------------------

test("429 with Retry-After 120: no call before 120 s, whatever the trigger, then one", async () => {
  let answer = ok({ error: "too_many_requests" }, { status: 429, retryAfter: "120" });
  const { reads, clock, events } = setup({ answers: { events: () => answer } });
  await reads.arrive(USER);
  await reads.refresh(USER, "enter");
  answer = READ_OK;
  clock.now += 119 * 1000;
  await reads.refresh(USER, "enter");
  await reads.refresh(USER, "foreground");
  await reads.refresh(USER, "arrive");
  assert.equal(events().length, 1, "aucun essai pendant l'attente imposée");
  clock.now += 1000;
  await reads.refresh(USER, "enter");
  assert.equal(events().length, 2);
});

test("429 with a copy: the copy stays, dated; without a copy: the waiting note", async () => {
  const limited = ok({ error: "too_many_requests" }, { status: 429, retryAfter: "90" });
  const withCopy = setup({ answers: { events: limited } });
  await withCopy.reads.arrive(USER);
  await withCopy.reads.refresh(USER, "enter");
  assert.equal(withCopy.reads.view().summary, "Aujourd'hui dans l'agenda · 2");
  assert.equal(withCopy.reads.view().copy, "copie de 08:12");
  assert.equal(withCopy.reads.view().note, "");

  const without = setup({ answers: { events: limited }, rows: { [USER]: ROW_NO_COPY } });
  await without.reads.arrive(USER);
  await without.reads.refresh(USER, "enter");
  assert.equal(without.reads.view().note, "Agenda déjà lu à l'instant, nouvel essai dans 2 min.");
  assert.deepEqual(without.reads.view().events, []);
});

// --- Pannes ---------------------------------------------------------------------------------------------

test("503, timeout, network cut, server error: the copy and its time; without a copy, a neutral note", async () => {
  const lost = [ok({ error: "google_unavailable" }, { status: 503 }), ok({ error: "server_error" }, { status: 500 }), { error: "timeout" }, { error: "network" }];
  for (const reply of lost) {
    const withCopy = setup({ answers: { events: reply } });
    await withCopy.reads.arrive(USER);
    await withCopy.reads.refresh(USER, "enter");
    assert.equal(withCopy.reads.view().copy, "copie de 08:12", JSON.stringify(reply));
    assert.equal(withCopy.reads.view().note, "", JSON.stringify(reply));

    const without = setup({ answers: { events: reply }, rows: { [USER]: ROW_NO_COPY } });
    await without.reads.arrive(USER);
    await without.reads.refresh(USER, "enter");
    assert.equal(without.reads.view().note, "Agenda momentanément indisponible.", JSON.stringify(reply));
  }
});

test("a reply marked offline by the door (session not verified): the offline note, no exception", async () => {
  const { reads } = setup({ answers: { events: { error: "offline" } }, rows: { [USER]: ROW_NO_COPY } });
  await reads.arrive(USER);
  await reads.refresh(USER, "enter");
  assert.equal(reads.view().note, "Pas de réseau : l'agenda n'est pas disponible pour l'instant.");
});

// --- Le lien change -------------------------------------------------------------------------------------

test("« à reconnecter » (200 or 409): saved as « reconnect », calendar data kept, copy still shown", async () => {
  for (const reply of [ok({ linked: true, status: "needs_reconnect" }), { status: 409, body: { error: "needs_reconnect" }, retryAfter: null }]) {
    const { reads, cache } = setup({ answers: { events: reply } });
    await reads.arrive(USER);
    await reads.refresh(USER, "enter");
    assert.deepEqual(cache.savedLinks, [{ userId: USER, link: { status: "reconnect", calendarList: true, selectedCount: 2 } }], JSON.stringify(reply));
    const view = reads.view();
    assert.equal(view.reconnect, true);
    assert.equal(view.note, "Google Agenda te demande de te reconnecter.");
    assert.equal(view.summary, "Aujourd'hui dans l'agenda · 2", "la copie reste visible");
  }
});

test("« à reconnecter » in the local copy: no read at all, the reconnect button shown", async () => {
  const { reads, api } = setup({ rows: { [USER]: { ...ROW, status: "reconnect" } } });
  await reads.arrive(USER);
  await reads.refresh(USER, "enter");
  assert.equal(api.calls.length, 0, "un lien mort ne se lit pas");
  assert.equal(reads.view().reconnect, true);
});

test("Q5: « Reconnecter » greyed when offline, usable when online", async () => {
  const { reads } = setup({ rows: { [USER]: { ...ROW, status: "reconnect" } } });
  await reads.arrive(USER);
  assert.equal(reads.view({ online: false }).reconnectDisabled, true);
  assert.equal(reads.view({ online: true }).reconnectDisabled, false);
  assert.equal(reads.view().reconnectDisabled, false, "en ligne par défaut");
});

test("« pas lié » (200 or 409): local copy cleared, banner gone, no call afterwards", async () => {
  for (const reply of [ok({ linked: false }), { status: 409, body: { error: "not_linked" }, retryAfter: null }]) {
    const { reads, cache, clock, events } = setup({ answers: { events: reply } });
    await reads.arrive(USER);
    await reads.refresh(USER, "enter");
    assert.equal(cache.cleared(), 1, JSON.stringify(reply));
    assert.equal(reads.view().visible, false, JSON.stringify(reply));
    clock.now += 10 * MIN;
    await reads.refresh(USER, "enter");
    assert.equal(events().length, 1, JSON.stringify(reply));
  }
});

// --- Déconnexion, lien défait ailleurs ---------------------------------------------------------------------

test("reset during a read (sign-out): the late reply is ignored, nothing saved, nothing shown", async () => {
  const { reads, api, cache } = setup({ answers: { events: "hold" } });
  await reads.arrive(USER);
  const pending = reads.refresh(USER, "enter");
  await flush();
  reads.reset();
  assert.equal(reads.view().visible, false, "vidé à la déconnexion");
  api.held[0].resolve(READ_OK);
  await pending;
  assert.deepEqual(cache.savedReads, []);
  assert.equal(reads.view().visible, false);
});

test("reset forgets the session: the next account starts with no read, no wait and nothing shown", async () => {
  const { reads, cache, events } = setup({ answers: { events: ok({ error: "too_many_requests" }, { status: 429, retryAfter: "3600" }) } });
  await reads.arrive(USER);
  await reads.refresh(USER, "enter");
  reads.reset();
  cache.data[OTHER] = ROW;
  await reads.arrive(OTHER);
  await reads.refresh(OTHER, "arrive");
  assert.equal(events().length, 2, "l'attente du 429 et l'heure de lecture de A ne valent pas pour B");
  assert.equal(events()[1].userId, OTHER);
});

test("reset while A's copy is being read: B, arriving next, never sees it", async () => {
  const cache = fakeCache({ [USER]: ROW }, { holdRead: true });
  const { reads } = setup({ cache });
  const arrivalA = reads.arrive(USER);
  await flush();
  reads.reset();
  const arrivalB = reads.arrive(OTHER);
  await flush();
  cache.heldReads[0](); // la copie de A arrive après la déconnexion
  await arrivalA;
  assert.equal(reads.view().visible, false, "la copie de A montrée à B");
  cache.heldReads[1]();
  await arrivalB;
  assert.equal(reads.view().visible, false);
});

test("a copy read that ends after a successful read never brings the older copy back", async () => {
  const cache = fakeCache({ [USER]: ROW });
  const { reads, api } = setup({ cache, answers: { events: "hold" } });
  await reads.arrive(USER);
  const reading = reads.refresh(USER, "enter");
  await flush();
  let release;
  cache.read = () => new Promise((resolve) => { release = () => resolve({ ...ROW }); });
  const arrival = reads.arrive(USER);
  api.held[0].resolve(READ_OK);
  await reading;
  assert.equal(reads.view().summary, "Aujourd'hui dans l'agenda · 3");
  release();
  await arrival;
  assert.equal(reads.view().summary, "Aujourd'hui dans l'agenda · 3", "la vieille copie ne revient pas");
});

// --- Le jour montré, et le dépliage --------------------------------------------------------------------------

test("the day is chosen at arrival: « Aujourd'hui » before 20:00, « Demain » from 20:00", async () => {
  const morning = setup({ now: at("19:59") });
  await morning.reads.arrive(USER);
  assert.equal(morning.reads.view().day, "today");
  const evening = setup({ now: at("20:00") });
  await evening.reads.arrive(USER);
  assert.equal(evening.reads.view().day, "tomorrow");
  assert.equal(evening.reads.view().summary, "Demain dans l'agenda · 1");
});

test("never under the eyes: 19:59 -> 20:01, the day stays, folded or unfolded, read or not", async () => {
  const { reads, clock } = setup({ now: at("19:59") });
  await reads.arrive(USER);
  reads.toggle();
  assert.equal(reads.view().day, "today");
  clock.now = at("20:01");
  assert.equal(reads.view().day, "today", "un redessin ne change pas le jour");
  await reads.refresh(USER, "foreground");
  assert.equal(reads.view().day, "today", "la réponse ne change pas le jour");
  reads.toggle();
  assert.equal(reads.view().expanded, false);
  assert.match(reads.view().summary, /^Aujourd'hui/, "replier ne change pas le jour");
});

test("unfolding chooses the day again: folded at 19:58, unfolded at 20:02 -> Demain, and the line follows", async () => {
  const { reads, clock } = setup({ now: at("19:58") });
  await reads.arrive(USER);
  assert.match(reads.view().summary, /^Aujourd'hui/);
  clock.now = at("20:02");
  reads.toggle();
  const open = reads.view();
  assert.equal(open.expanded, true);
  assert.equal(open.day, "tomorrow");
  assert.deepEqual(titles(open), ["Train"]);
  assert.equal(open.summary, "Demain dans l'agenda · 1");
  reads.toggle();
  assert.equal(reads.view().summary, "Demain dans l'agenda · 1", "replié : la ligne garde Demain");
});

test("a new arrival chooses the day again (after 20:00: Demain)", async () => {
  const { reads, clock } = setup({ now: at("19:59") });
  await reads.arrive(USER);
  clock.now = at("20:01");
  await reads.arrive(USER);
  assert.equal(reads.view().day, "tomorrow");
});

test("Q3: every arrival folds the banner; a redraw keeps it as it is", async () => {
  const { reads } = setup();
  await reads.arrive(USER);
  reads.toggle();
  assert.equal(reads.view().expanded, true);
  assert.equal(reads.view().expanded, true, "un redessin ne replie pas");
  await reads.refresh(USER, "enter");
  assert.equal(reads.view().expanded, true, "une réponse ne replie pas");
  await reads.arrive(USER);
  assert.equal(reads.view().expanded, false);
});

test("the day buttons: the list and the folded line follow the day touched", async () => {
  const { reads } = setup();
  await reads.arrive(USER);
  reads.toggle();
  reads.chooseDay("tomorrow");
  assert.equal(reads.view().day, "tomorrow");
  assert.deepEqual(titles(reads.view()), ["Train"]);
  assert.equal(reads.view().summary, "Demain dans l'agenda · 1");
  reads.chooseDay("today");
  assert.deepEqual(titles(reads.view()), ["Café", "Dentiste"]);
  reads.chooseDay("yesterday");
  assert.equal(reads.view().day, "today", "un jour inconnu est ignoré");
});

test("the day keeps its date until the next choice (no jump at midnight)", async () => {
  const { reads, clock } = setup({ now: at("23:59") });
  await reads.arrive(USER);
  assert.equal(reads.view().day, "tomorrow");
  clock.now = at("23:59") + 2 * MIN; // 00:01 le 25
  assert.equal(reads.view().summary, "Demain dans l'agenda · 1", "toujours le 25, pas le 26");
});

test("emptyDay: true only for a day known with no event (the « aucun » case)", async () => {
  const rows = { [USER]: { ...ROW, days: { [TODAY]: [], [TOMORROW]: DAYS[TOMORROW] } } };
  const { reads } = setup({ rows });
  await reads.arrive(USER);
  assert.equal(reads.view().summary, "Aujourd'hui dans l'agenda · aucun");
  assert.equal(reads.view().emptyDay, true);
  reads.chooseDay("tomorrow");
  assert.equal(reads.view().emptyDay, false);
});

test("onChange is called when the banner has something new to show", async () => {
  const { reads, changes } = setup();
  await reads.arrive(USER);
  const afterArrival = changes();
  assert.ok(afterArrival >= 1, "copie lue");
  await reads.refresh(USER, "enter");
  assert.ok(changes() > afterArrival, "réponse appliquée");
  const beforeToggle = changes();
  reads.toggle();
  reads.chooseDay("tomorrow");
  assert.equal(changes(), beforeToggle + 2);
  reads.reset();
  assert.equal(changes(), beforeToggle + 3);
});

// --- Un dessin qui plante ------------------------------------------------------------------------------------
// Le dessin du bandeau peut planter. arrive() et refresh() ne rejettent quand
// même jamais (app.js ne les attend pas, ou les attend avec les tâches), et
// l'erreur part vers onError (agendaReads.js n'écrit jamais dans la console :
// c'est l'écran, agendaBlock.js, qui l'y écrit).

function brokenDrawing({ onError } = {}) {
  const api = fakeApi();
  const cache = fakeCache({ [USER]: ROW });
  const state = { online: true, failing: false };
  const errors = [];
  const options = {
    api, cache,
    now: () => new Date(T0),
    timeZone: () => ZONE,
    isOnline: () => state.online,
    onChange: () => { if (state.failing) throw new Error("dessin en échec"); },
  };
  if (onError !== "none") options.onError = onError ?? ((err) => errors.push(err));
  return { reads: createAgendaReads(options), api, state, errors };
}

test("a drawing that fails: refresh never rejects, online (reply applied) or offline (offline note)", async () => {
  const online = brokenDrawing();
  await online.reads.arrive(USER);
  online.state.failing = true;
  await online.reads.refresh(USER, "enter"); // ne rejette pas
  assert.equal(online.api.calls.length, 1);
  assert.deepEqual(titles(online.reads.view()).sort(), ["Banque", "Café", "Dentiste"], "la réponse est appliquée");
  assert.ok(online.errors.length >= 1 && online.errors.every((err) => err.message === "dessin en échec"), "l'erreur part vers onError");

  const offline = brokenDrawing();
  await offline.reads.arrive(USER);
  offline.state.failing = true;
  offline.state.online = false;
  await offline.reads.refresh(USER, "enter"); // ne rejette pas
  assert.equal(offline.api.calls.length, 0);
  assert.ok(offline.errors.length >= 1);
});

test("a drawing that fails: arrive never rejects, the copy is still read, and the next read is not blocked", async () => {
  const t = brokenDrawing();
  t.state.failing = true;
  await t.reads.arrive(USER); // ne rejette pas
  assert.equal(t.reads.view().visible, true, "la copie est lue");
  await t.reads.refresh(USER, "enter"); // ne rejette pas
  assert.equal(t.api.calls.length, 1, "la lecture part quand même");
  assert.ok(t.errors.length >= 2);
});

test("onError that fails itself, or left out (default: nothing): arrive and refresh never reject, and nothing reaches the console", async () => {
  const seen = [];
  const names = ["log", "info", "warn", "error", "debug", "trace"];
  const original = Object.fromEntries(names.map((n) => [n, console[n]]));
  for (const n of names) console[n] = (...args) => { seen.push(args); };
  try {
    for (const onError of [() => { throw new Error("onError en échec"); }, "none"]) {
      const t = brokenDrawing({ onError });
      t.state.failing = true;
      await t.reads.arrive(USER); // ne rejette pas
      await t.reads.refresh(USER, "enter"); // ne rejette pas
      assert.equal(t.api.calls.length, 1, typeof onError === "function" ? "onError qui plante" : "sans onError");
    }
  } finally {
    for (const n of names) console[n] = original[n];
  }
  assert.deepEqual(seen, []);
});

// --- Structure -------------------------------------------------------------------------------------------------

const SOURCE = readFileSync(new URL("./agendaReads.js", import.meta.url), "utf8");
const CODE_ONLY = SOURCE.split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");

test("structure: no drawing, no page, no console, no storage of its own", () => {
  for (const word of ["document", "innerHTML", "window", "localStorage", "sessionStorage", "console", "indexedDB", "fetch("]) {
    assert.ok(!CODE_ONLY.includes(word), `agendaReads.js ne doit pas utiliser ${word}`);
  }
});

test("structure: no French text written here, every text comes from agendaLogic.js", () => {
  assert.doesNotMatch(CODE_ONLY, /[À-ÿ«»]/u, "texte écrit dans agendaReads.js");
  assert.match(SOURCE, /from "\.\/agendaLogic\.js"/);
});

test("structure: the only network door is api.call, and only for « events »", () => {
  const calls = [...CODE_ONLY.matchAll(/api\.call\(\s*"([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(calls, ["events"]);
});
