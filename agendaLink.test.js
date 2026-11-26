import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeIndexedDB } from "./fakeIndexedDB.js";
import { createAgendaLink } from "./agendaLink.js";
import { createAgendaReads } from "./agendaReads.js";
import { RETURN_KEY, RETURN_MAX_AGE_MS, SETTINGS_TEXTS } from "./agendaLogic.js";

// Liaison Google Agenda côté app (agendaLink.js) : départ, retour, « finish »
// une seule fois, état et messages des Réglages, Délier, choix des agendas.
// Aucun réseau, aucun navigateur : une fausse fonction, un faux stockage
// d'onglet, une fausse copie locale, une fausse horloge.

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const STATE = "S".repeat(43);
const CODE = "CODE-DE-GOOGLE-SECRET";
const T0 = Date.parse("2026-11-24T09:00:00.000Z");
const GOOGLE = `https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=${STATE}`;

const ok = (body, extra = {}) => ({ status: 200, body, retryAfter: null, ...extra });
const FINISH_OK = ok({ linked: true, status: "active", calendarList: true });
const STATUS_ACTIVE = ok({ linked: true, status: "active", calendarList: true, selected: ["principal"] });
const ACTIVE_LINK = { linked: true, status: "active", calendarList: true, selectedCount: 1 };

// Fausse fonction : `answers[action]` est une réponse, une fonction (params) -> réponse,
// ou « hold » (réponse donnée plus tard par le test, via held).
function fakeApi(answers = {}) {
  const calls = [];
  const held = [];
  return {
    calls,
    held,
    of: (action) => calls.filter((c) => c.action === action),
    call: async (action, params = {}, { userId } = {}) => {
      calls.push({ action, params, userId });
      const answer = answers[action];
      if (answer === "hold") return new Promise((resolve) => held.push({ action, resolve }));
      if (typeof answer === "function") return answer(params);
      return answer ?? ok({ linked: false });
    },
  };
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function fakeCache(rows = {}) {
  const saved = [];
  let cleared = 0;
  const data = { ...rows };
  return {
    saved,
    data,
    cleared: () => cleared,
    read: async (userId) => data[userId] ?? null,
    saveLink: async (userId, link) => { saved.push({ userId, link }); data[userId] = { ...link, fetchedAt: null, days: null }; },
    clear: async () => { cleared += 1; for (const k of Object.keys(data)) delete data[k]; },
  };
}

function setup({ answers, stored = null, now = T0, cache = fakeCache() } = {}) {
  const storage = fakeStorage(stored ? { [RETURN_KEY]: JSON.stringify(stored) } : {});
  const api = fakeApi(answers);
  const clock = { now };
  const navigations = [];
  let changes = 0;
  const link = createAgendaLink({
    api, storage, cache, now: () => clock.now,
    navigate: (url) => navigations.push(url),
    onChange: () => { changes += 1; },
  });
  return { link, api, storage, cache, clock, navigations, changes: () => changes };
}

const granted = (over = {}) => ({ kind: "granted", code: CODE, state: STATE, at: T0, ...over });
const flush = () => new Promise((resolve) => setImmediate(resolve));

// --- Retour de Google : pris une fois, au démarrage --------------------------------------------

test("the return is taken from the tab storage once, at start, and the key is gone at once", () => {
  const { link, storage } = setup({ stored: granted() });
  assert.equal(link.takeReturn(), true, "un retour : les Réglages s'ouvrent");
  assert.equal(storage.getItem(RETURN_KEY), null);
  assert.equal(link.takeReturn(), false, "rien de plus au second relevé");
});

test("no return stored: nothing to do, Settings are not requested", () => {
  const { link } = setup();
  assert.equal(link.takeReturn(), false);
  assert.equal(link.takeSettingsRequest(), false);
});

test("a return asks for Settings once (the welcome screen is skipped once)", () => {
  const { link } = setup({ stored: granted() });
  link.takeReturn();
  assert.equal(link.takeSettingsRequest(), true);
  assert.equal(link.takeSettingsRequest(), false);
});

test("granted, waiting for the session: « en cours » in the view, nothing sent yet", () => {
  const { link, api } = setup({ stored: granted() });
  link.takeReturn();
  assert.equal(link.snapshot().busy, "finishing");
  assert.equal(link.view({ online: false }).state, "linking", "jamais « pas lié » pendant l'attente");
  assert.equal(api.calls.length, 0, "rien ne part avant la session vérifiée");
});

test("refused or failed at Google: no finish, the message at once, nothing waits for the session", async () => {
  for (const [kind, words] of [["denied", /refusé/], ["failed", /recommence/i]]) {
    const { link, api } = setup({ stored: { kind, at: T0 } });
    assert.equal(link.takeReturn(), true);
    assert.match(link.snapshot().message, words, kind);
    assert.equal(link.snapshot().busy, null);
    await link.sessionVerified(USER);
    assert.equal(api.of("finish").length, 0, kind);
  }
});

test("an unreadable stored return: no finish, nothing to say, Settings not forced", () => {
  const storage = fakeStorage({ [RETURN_KEY]: "{cassé" });
  const api = fakeApi();
  const link = createAgendaLink({ api, storage, cache: fakeCache(), now: () => T0, navigate() {}, onChange() {} });
  assert.equal(link.takeReturn(), false);
  assert.equal(storage.getItem(RETURN_KEY), null, "même illisible, l'entrée est retirée");
});

// --- « finish » : une seule fois --------------------------------------------------------------

test("finish is called once, with the code and state, for the verified account", async () => {
  const { link, api } = setup({ stored: granted(), answers: { finish: FINISH_OK } });
  link.takeReturn();
  await link.sessionVerified(USER);
  assert.deepEqual(api.of("finish"), [{ action: "finish", params: { code: CODE, state: STATE }, userId: USER }]);
  assert.equal(link.snapshot().message, "Google Agenda est lié.");
  assert.equal(link.snapshot().busy, null);
});

test("two session checks, even at the same time, give one finish", async () => {
  const { link, api } = setup({ stored: granted(), answers: { finish: "hold" } });
  link.takeReturn();
  const a = link.sessionVerified(USER);
  const b = link.sessionVerified(USER);
  await flush();
  assert.equal(api.of("finish").length, 1);
  api.held[0].resolve(FINISH_OK);
  await Promise.all([a, b]);
  await link.sessionVerified(USER);
  assert.equal(api.of("finish").length, 1);
});

test("the code and the state are nowhere but in the finish request: tab storage, snapshot, view, saved copy", async () => {
  const { link, api, storage, cache } = setup({ stored: granted(), answers: { finish: "hold" } });
  link.takeReturn();
  const seen = () => JSON.stringify([[...storage.map], link.snapshot(), link.view({}), cache.saved, cache.data]);
  assert.ok(!seen().includes(CODE) && !seen().includes(STATE), "avant finish");
  const done = link.sessionVerified(USER);
  await flush();
  assert.ok(!seen().includes(CODE) && !seen().includes(STATE), "pendant finish");
  api.held[0].resolve(FINISH_OK);
  await done;
  assert.ok(!seen().includes(CODE) && !seen().includes(STATE), "après finish");
});

test("a successful finish keeps the link in the local copy, stamped with the account", async () => {
  const { link, cache } = setup({ stored: granted(), answers: { finish: ok({ linked: true, status: "active", calendarList: false }) } });
  link.takeReturn();
  await link.sessionVerified(USER);
  assert.deepEqual(cache.saved, [{ userId: USER, link: { status: "active", calendarList: false, selectedCount: null } }]);
  assert.match(link.snapshot().message, /agenda principal/i);
});

test("a refused finish: the message, nothing saved, the old link untouched", async () => {
  const cache = fakeCache({ [USER]: { status: "active", calendarList: true, selectedCount: 2, fetchedAt: null, days: null } });
  const { link } = setup({ stored: granted(), cache, answers: { finish: ok({ error: "bad_state" }, { status: 400 }) } });
  link.takeReturn();
  await link.sessionVerified(USER);
  assert.match(link.snapshot().message, /expiré.*recommence/i);
  assert.deepEqual(cache.saved, []);
  assert.equal(cache.cleared(), 0);
});

test("a lost finish answer: « status » decides the message (linked after all, or not)", async () => {
  const linked = setup({ stored: granted(), answers: { finish: { error: "timeout" }, status: STATUS_ACTIVE } });
  linked.link.takeReturn();
  await linked.link.sessionVerified(USER);
  await linked.link.openSettings(USER).status;
  assert.equal(linked.link.snapshot().message, "Google Agenda est lié.");

  const notLinked = setup({ stored: granted(), answers: { finish: { error: "timeout" }, status: ok({ linked: false }) } });
  notLinked.link.takeReturn();
  await notLinked.link.sessionVerified(USER);
  await notLinked.link.openSettings(USER).status;
  assert.match(notLinked.link.snapshot().message, /ne répond pas/i);
});

test("Settings wait for finish before asking « status » (never a « not linked » read before the link)", async () => {
  const { link, api } = setup({ stored: granted(), answers: { finish: "hold", status: STATUS_ACTIVE } });
  link.takeReturn();
  const verified = link.sessionVerified(USER);
  const opened = link.openSettings(USER).status;
  await flush();
  assert.equal(api.of("status").length, 0, "status attend la fin de finish");
  api.held[0].resolve(FINISH_OK);
  await Promise.all([verified, opened]);
  assert.deepEqual(api.calls.map((c) => c.action), ["finish", "status"]);
  assert.equal(link.view({}).state, "active");
});

// --- Session absente, hors-ligne, retour trop vieux (D3, D4) ------------------------------------

test("signed out with a return waiting: no finish, the sign-in message, nothing kept", async () => {
  const { link, api, storage } = setup({ stored: granted() });
  link.takeReturn();
  assert.equal(link.signedOut(), SETTINGS_TEXTS.signInFirst);
  await link.sessionVerified(USER);
  assert.equal(api.of("finish").length, 0, "le code a été abandonné");
  assert.equal(storage.getItem(RETURN_KEY), null);
  assert.equal(link.signedOut(), "", "rien à dire une seconde fois");
});

test("signed out while finish is under way: its late answer changes nothing", async () => {
  const { link, api, cache } = setup({ stored: granted(), answers: { finish: "hold" } });
  link.takeReturn();
  const done = link.sessionVerified(USER);
  await flush();
  link.signedOut();
  api.held[0].resolve(FINISH_OK);
  await done;
  const s = link.snapshot();
  assert.deepEqual([s.link, s.message, s.busy], [null, "", null]);
  assert.deepEqual(cache.saved, [], "rien n'est rangé pour un compte qui vient de partir");
});

test("signed out with nothing waiting: no message", () => {
  const { link } = setup();
  link.takeReturn();
  assert.equal(link.signedOut(), "");
});

test("sign-out forgets everything in memory and in the tab storage (key and message)", async () => {
  const { link, storage } = setup({ answers: { status: STATUS_ACTIVE } });
  await link.openSettings(USER).status;
  storage.setItem(RETURN_KEY, JSON.stringify(granted()));
  link.signedOut();
  assert.equal(storage.getItem(RETURN_KEY), null);
  const s = link.snapshot();
  assert.deepEqual([s.link, s.message, s.busy], [null, "", null]);
});

test("offline at the return: the return waits in memory, and finish goes when the session is verified", async () => {
  const { link, api, clock } = setup({ stored: granted(), answers: { finish: FINISH_OK } });
  link.takeReturn();
  clock.now = T0 + RETURN_MAX_AGE_MS - 1000;
  await link.sessionVerified(USER);
  assert.equal(api.of("finish").length, 1);
});

test("a return older than 10 minutes when the session comes: no finish, « expiré »", async () => {
  const { link, api, clock } = setup({ stored: granted() });
  link.takeReturn();
  clock.now = T0 + RETURN_MAX_AGE_MS + 1;
  await link.sessionVerified(USER);
  assert.equal(api.of("finish").length, 0);
  assert.match(link.snapshot().message, /expiré.*recommence/i);
  assert.equal(link.snapshot().busy, null);
});

test("a return that grew too old while offline stops saying « en cours »", () => {
  const { link, clock } = setup({ stored: granted() });
  link.takeReturn();
  clock.now = T0 + RETURN_MAX_AGE_MS + 1;
  assert.equal(link.snapshot().busy, null);
  assert.match(link.snapshot().message, /expiré/i);
});

test("the verified session also drops a local copy left by another account", async () => {
  const dropped = [];
  const cache = { ...fakeCache(), read: async (userId) => { dropped.push(userId); return null; } };
  const { link } = setup({ cache });
  await link.sessionVerified(OTHER);
  assert.deepEqual(dropped, [OTHER], "la lecture de la copie par le compte vérifié efface celle d'un autre (storage.js)");
});

// --- Réglages : copie locale, puis « status » -----------------------------------------------------

test("opening Settings: the local copy first, then one « status », which is saved", async () => {
  const cache = fakeCache({ [USER]: { status: "reconnect", calendarList: true, selectedCount: 3, fetchedAt: null, days: null } });
  const { link, api } = setup({ cache, answers: { status: "hold" } });
  const opened = link.openSettings(USER).status;
  await flush();
  assert.equal(link.view({}).state, "reconnect", "la copie locale tant que status n'a pas répondu");
  api.held[0].resolve(STATUS_ACTIVE);
  await opened;
  assert.equal(api.of("status").length, 1);
  assert.equal(link.view({}).state, "active");
  assert.deepEqual(cache.saved.at(-1), { userId: USER, link: { status: "active", calendarList: true, selectedCount: 1 } });
});

test("« status » says not linked (unlinked elsewhere): the local copy is cleared", async () => {
  const cache = fakeCache({ [USER]: { status: "active", calendarList: true, selectedCount: 1, fetchedAt: null, days: null } });
  const { link } = setup({ cache, answers: { status: ok({ linked: false }) } });
  await link.openSettings(USER).status;
  assert.equal(cache.cleared(), 1);
  assert.equal(link.view({}).state, "none");
});

test("« status » fails: the local copy stays on screen, no message; no copy: unknown, no button", async () => {
  const cache = fakeCache({ [USER]: { status: "active", calendarList: true, selectedCount: 2, fetchedAt: null, days: null } });
  const withCopy = setup({ cache, answers: { status: { error: "timeout" } } });
  await withCopy.link.openSettings(USER).status;
  assert.equal(withCopy.link.view({}).state, "active");
  assert.equal(withCopy.link.snapshot().message, "");
  const without = setup({ answers: { status: { status: 503, body: {}, retryAfter: null } } });
  await without.link.openSettings(USER).status;
  assert.equal(without.link.view({}).state, "unknown");
  assert.equal(without.cache.cleared(), 0);
});

// Settled : la promesse est-elle terminée maintenant (sans attendre) ?
const isSettled = async (promise) => {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  await flush();
  return done;
};

test("opening Settings gives two waits: the local copy at once, « status » when it answers", async () => {
  const cache = fakeCache({ [USER]: { status: "active", calendarList: true, selectedCount: 2, fetchedAt: null, days: null } });
  const { link, api } = setup({ cache, answers: { status: "hold" } });
  const { copy, status } = link.openSettings(USER);
  assert.equal(await isSettled(copy), true, "la copie locale ne dépend pas du réseau");
  assert.equal(await isSettled(status), false, "status n'a pas répondu");
  assert.equal(link.view({}).state, "active", "le bloc se dessine depuis la copie");
  assert.equal(api.of("status").length, 1);
  api.held[0].resolve(STATUS_ACTIVE);
  assert.equal(await isSettled(status), true);
});

test("no local copy and no « status » answer yet: the neutral line (D6), never « pas lié »; then the answer", async () => {
  const { link, api } = setup({ answers: { status: "hold" } });
  const { copy, status } = link.openSettings(USER);
  await copy;
  const before = link.view({});
  assert.equal(before.state, "unknown");
  assert.equal(before.line, SETTINGS_TEXTS.unknown);
  assert.notEqual(before.line, SETTINGS_TEXTS.notLinked);
  assert.deepEqual(Object.values(before.buttons), [false, false, false, false], "aucun bouton tant qu'on ne sait pas");
  api.held[0].resolve(ok({ linked: false }));
  await status;
  assert.equal(link.view({}).state, "none", "« pas lié » seulement après la réponse");
});

test("just after a Google return (finish under way): « Liaison avec Google en cours… » until finish ends, the copy wait does not wait for finish", async () => {
  for (const [label, finishAnswer, afterFinish] of [["finish réussi", FINISH_OK, "active"], ["finish perdu", { error: "timeout" }, "unknown"]]) {
    const { link, api } = setup({ stored: granted(), answers: { finish: "hold", status: "hold" } });
    link.takeReturn();
    const verified = link.sessionVerified(USER);
    const { copy, status } = link.openSettings(USER);
    assert.equal(await isSettled(copy), true, `${label} : la copie n'attend pas finish`);
    const during = link.view({});
    assert.equal(during.state, "linking", label);
    assert.equal(during.line, SETTINGS_TEXTS.linking, label);
    assert.equal(during.line, "Liaison avec Google en cours…");
    assert.deepEqual(Object.values(during.buttons), [false, false, false, false], label);
    assert.equal(api.of("status").length, 0, `${label} : status attend la fin de finish`);
    api.held[0].resolve(finishAnswer);
    await verified;
    await flush();
    const after = link.view({});
    assert.equal(after.state, afterFinish, `${label} : après finish, avant status`);
    assert.notEqual(after.state, "none", `${label} : jamais « pas lié » avant la réponse de status`);
    assert.equal(api.of("status").length, 1, label);
    api.held[1].resolve(STATUS_ACTIVE);
    await status;
    assert.equal(link.view({}).state, "active", label);
  }
});

test("the five functions app.js calls never throw: storage missing, throwing or unreadable; local copy failing at once or later", async () => {
  const boom = () => { throw new Error("cassé"); };
  const storages = [
    ["absent", null],
    ["tout lève", { getItem: boom, setItem: boom, removeItem: boom }],
    ["effacement qui lève", { getItem: () => JSON.stringify(granted()), setItem: boom, removeItem: boom }],
    ["valeur illisible", { getItem: (k) => (k === RETURN_KEY ? "{cassé" : null), setItem() {}, removeItem() {} }],
    ["valeur énorme", { getItem: () => "x".repeat(1_000_000), setItem() {}, removeItem() {} }],
  ];
  const caches = [
    ["copie en échec plus tard", { read: async () => boom(), saveLink: async () => boom(), clear: async () => boom() }],
    ["copie en échec tout de suite", { read: boom, saveLink: boom, clear: boom }],
  ];
  for (const [sLabel, storage] of storages) {
    for (const [cLabel, cache] of caches) {
      const label = `${sLabel} / ${cLabel}`;
      const link = createAgendaLink({ api: fakeApi(), storage, cache, now: () => T0, navigate() {}, onChange() {} });
      assert.doesNotThrow(() => link.takeReturn(), label);
      assert.doesNotThrow(() => link.takeSettingsRequest(), label);
      await assert.doesNotReject(async () => link.sessionVerified(USER), label);
      assert.doesNotThrow(() => link.cameBack(), label);
      const { copy, status } = link.openSettings(USER);
      await assert.doesNotReject(copy, label);
      await assert.doesNotReject(status, label);
      assert.doesNotThrow(() => link.signedOut(), label);
      assert.doesNotThrow(() => link.signedOut(), label);
    }
  }
  // Les deux attentes de openSettings n'échouent jamais, même si l'appel lui-même échoue.
  const rejecting = { call: async () => { throw new Error("appel en échec"); } };
  const link = createAgendaLink({ api: rejecting, storage: null, cache: fakeCache(), now: () => T0, navigate() {}, onChange() {} });
  const { copy, status } = link.openSettings(USER);
  await assert.doesNotReject(copy);
  await assert.doesNotReject(status);
});

test("offline Settings: the local copy, greyed, and « status » is still asked only through the API (which says offline)", async () => {
  const cache = fakeCache({ [USER]: { status: "active", calendarList: true, selectedCount: 2, fetchedAt: null, days: null } });
  const { link } = setup({ cache, answers: { status: { error: "offline" } } });
  await link.openSettings(USER).status;
  const v = link.view({ online: false });
  assert.equal(v.state, "active");
  assert.equal(v.disabled, true);
  assert.equal(link.snapshot().message, "");
});

// --- Lier : départ vers Google ---------------------------------------------------------------------

test("« Lier »: one start, then the departure to Google's consent screen", async () => {
  const { link, api, navigations } = setup({ answers: { start: ok({ url: GOOGLE }) } });
  await link.start(USER);
  assert.equal(api.of("start").length, 1);
  assert.deepEqual(navigations, [GOOGLE]);
  assert.equal(link.snapshot().busy, "leaving", "les boutons restent grisés pendant le départ");
});

test("an address that is not Google's consent screen: no departure, a message, buttons back", async () => {
  const { link, navigations } = setup({ answers: { start: ok({ url: "https://example.test/o/oauth2/v2/auth" }) } });
  await link.start(USER);
  assert.deepEqual(navigations, []);
  assert.equal(link.snapshot().message, SETTINGS_TEXTS.linkNotDone);
  assert.equal(link.snapshot().busy, null);
});

test("start refused (429, offline): no departure, the message", async () => {
  for (const [answer, words] of [[{ status: 429, body: {}, retryAfter: "600" }, /10 min/], [{ error: "offline" }, /pas de réseau/i]]) {
    const { link, navigations } = setup({ answers: { start: answer } });
    await link.start(USER);
    assert.deepEqual(navigations, []);
    assert.match(link.snapshot().message, words);
  }
});

test("a double tap on « Lier » gives one start", async () => {
  const { link, api } = setup({ answers: { start: "hold" } });
  const a = link.start(USER);
  const b = link.start(USER);
  await flush();
  assert.equal(api.of("start").length, 1);
  api.held[0].resolve(ok({ url: GOOGLE }));
  await Promise.all([a, b]);
  assert.equal(api.of("start").length, 1);
});

// --- Liaison abandonnée (D5) ------------------------------------------------------------------------

test("back from Google without a return: « n'a pas abouti », buttons back, the mark is gone", async () => {
  const { link } = setup({ answers: { start: ok({ url: GOOGLE }) } });
  await link.start(USER);
  link.cameBack();
  assert.equal(link.snapshot().message, SETTINGS_TEXTS.linkNotDone);
  assert.equal(link.snapshot().busy, null);
  link.cameBack();
  assert.equal(link.snapshot().message, SETTINGS_TEXTS.linkNotDone, "une seconde fois : rien de nouveau");
});

test("coming back without having left: nothing", () => {
  const { link } = setup();
  link.cameBack();
  assert.equal(link.snapshot().message, "");
});

test("coming back never re-enables anything while start or finish is under way", async () => {
  const leaving = setup({ answers: { start: "hold" } });
  const pending = leaving.link.start(USER);
  await flush();
  leaving.link.cameBack();
  assert.equal(leaving.link.snapshot().busy, "starting");
  assert.equal(leaving.link.snapshot().message, "");
  leaving.api.held[0].resolve(ok({ url: GOOGLE }));
  await pending;

  const finishing = setup({ stored: granted(), answers: { finish: "hold" } });
  finishing.link.takeReturn();
  const done = finishing.link.sessionVerified(USER);
  await flush();
  finishing.link.cameBack();
  assert.equal(finishing.link.snapshot().busy, "finishing");
  assert.equal(finishing.link.snapshot().message, "");
  finishing.api.held[0].resolve(FINISH_OK);
  await done;
});

test("the departure mark lives in memory only: nothing written to the tab storage", async () => {
  const { link, storage } = setup({ answers: { start: ok({ url: GOOGLE }) } });
  await link.start(USER);
  assert.deepEqual([...storage.map], []);
});

// --- Délier ---------------------------------------------------------------------------------------------

test("« Délier »: one unlink; the copy goes as soon as the server answers, even without Google's word", async () => {
  for (const revoked of [true, false]) {
    const cache = fakeCache({ [USER]: { status: "active", calendarList: true, selectedCount: 1, fetchedAt: null, days: null } });
    const { link, api } = setup({ cache, answers: { status: STATUS_ACTIVE, unlink: ok({ linked: false, revoked }) } });
    await link.openSettings(USER).status;
    await link.unlink(USER);
    assert.equal(api.of("unlink").length, 1);
    assert.equal(cache.cleared(), 1, `revoked: ${revoked}`);
    assert.equal(link.view({}).state, "none");
    assert.match(link.snapshot().message, revoked ? /^Google Agenda est délié\.$/ : /compte Google/);
  }
});

test("« Délier » with no answer: the copy stays, the link too, a message", async () => {
  for (const answer of [{ error: "offline" }, { error: "timeout" }, { status: 503, body: {}, retryAfter: null }]) {
    const cache = fakeCache({ [USER]: { status: "active", calendarList: true, selectedCount: 1, fetchedAt: null, days: null } });
    const { link } = setup({ cache, answers: { status: STATUS_ACTIVE, unlink: answer } });
    await link.openSettings(USER).status;
    await link.unlink(USER);
    assert.equal(cache.cleared(), 0, JSON.stringify(answer));
    assert.equal(link.view({}).state, "active");
    assert.notEqual(link.snapshot().message, "");
  }
});

test("a double tap on « Oui, délier » gives one unlink", async () => {
  const { link, api } = setup({ answers: { status: STATUS_ACTIVE, unlink: "hold" } });
  await link.openSettings(USER).status;
  const a = link.unlink(USER);
  const b = link.unlink(USER);
  await flush();
  assert.equal(api.of("unlink").length, 1);
  assert.equal(link.snapshot().busy, "unlinking");
  api.held[0].resolve(ok({ linked: false, revoked: true }));
  await Promise.all([a, b]);
});

// Le redessin des Réglages peut planter. « Délier » va quand même jusqu'au bout,
// et l'erreur part vers onError (agendaLink.js n'écrit jamais dans la console :
// c'est l'écran, agendaSettings.js, qui l'y écrit).
function brokenRedraw({ onError, unlinkAnswer = ok({ linked: false, revoked: true }) } = {}) {
  const redraw = { failing: false, failAfterAnswer: false };
  const cache = fakeCache({ [USER]: { status: "active", calendarList: true, selectedCount: 1, fetchedAt: null, days: null } });
  const api = fakeApi({
    status: STATUS_ACTIVE,
    unlink: () => { if (redraw.failAfterAnswer) redraw.failing = true; return unlinkAnswer; },
  });
  const errors = [];
  const options = {
    api, storage: fakeStorage(), cache, now: () => T0, navigate: () => {},
    onChange: () => { if (redraw.failing) throw new Error("redessin en échec"); },
  };
  if (onError !== "none") options.onError = onError ?? ((err) => errors.push(err));
  return { link: createAgendaLink(options), api, cache, errors, redraw };
}

test("« Délier », the redraw failing BEFORE the sending: the unlink is still sent, and nothing stays « unlinking »", async () => {
  const t = brokenRedraw();
  await t.link.openSettings(USER).status;
  t.redraw.failing = true;
  await t.link.unlink(USER); // ne rejette pas
  assert.equal(t.api.of("unlink").length, 1, "l'envoi a lieu");
  assert.equal(t.link.snapshot().busy, null, "pas bloqué sur « en train de délier »");
  assert.equal(t.link.snapshot().link?.linked, false);
  assert.equal(t.cache.cleared(), 1);
  assert.ok(t.errors.length >= 1 && t.errors.every((err) => err.message === "redessin en échec"), "l'erreur part vers onError");
});

test("« Délier », the redraw failing AFTER the server's answer: the Settings chain calls onUnlinked, and the banner is emptied", async () => {
  // Le bandeau, avec sa copie montrée (vrai contrôleur, fausse copie locale).
  const reads = createAgendaReads({
    api: { call: async () => ({ error: "offline" }) },
    cache: {
      read: async () => ({ status: "active", calendarList: true, selectedCount: 1, fetchedAt: "2026-11-24T07:12:00.000Z", days: { "2026-11-24": [{ id: "e1", calendarId: "principal", start: "09:00", end: "09:30", title: "Café" }], "2026-11-25": [] } }),
      saveRead: async () => {}, saveLink: async () => {}, clear: async () => {},
    },
    now: () => new Date(T0), timeZone: () => "Europe/Paris", isOnline: () => true,
  });
  await reads.arrive(USER);
  assert.equal(reads.view().visible, true, "bandeau montré avant « Délier »");

  const t = brokenRedraw();
  await t.link.openSettings(USER).status;
  t.redraw.failAfterAnswer = true;
  let onUnlinkedCalls = 0;
  const onUnlinked = () => { onUnlinkedCalls += 1; reads.reset(); };
  // La ligne exacte de agendaSettings.js (bouton « Oui, délier »).
  await t.link.unlink(USER).then(() => { if (t.link.snapshot().link?.linked === false) onUnlinked(); });
  assert.equal(t.api.of("unlink").length, 1);
  assert.ok(t.errors.length >= 1, "le redessin a bien planté après la réponse");
  assert.equal(onUnlinkedCalls, 1, "onUnlinked appelé");
  assert.equal(reads.view().visible, false, "bandeau vidé");
  assert.equal(t.link.snapshot().busy, null);
});

test("onError that fails itself, or left out (default: nothing): « Délier » still ends, before or after the answer, and nothing reaches the console", async () => {
  const seen = [];
  const names = ["log", "info", "warn", "error", "debug", "trace"];
  const original = Object.fromEntries(names.map((n) => [n, console[n]]));
  for (const n of names) console[n] = (...args) => { seen.push(args); };
  try {
    for (const onError of [() => { throw new Error("onError en échec"); }, "none"]) {
      for (const when of ["before", "after"]) {
        const t = brokenRedraw({ onError });
        await t.link.openSettings(USER).status;
        if (when === "before") t.redraw.failing = true;
        else t.redraw.failAfterAnswer = true;
        await t.link.unlink(USER); // ne rejette pas
        const label = `${typeof onError === "function" ? "onError qui plante" : "sans onError"}, ${when}`;
        assert.equal(t.api.of("unlink").length, 1, label);
        assert.equal(t.link.snapshot().busy, null, label);
        assert.equal(t.link.snapshot().link?.linked, false, label);
      }
    }
  } finally {
    for (const n of names) console[n] = original[n];
  }
  assert.deepEqual(seen, []);
});

// --- Choix des agendas --------------------------------------------------------------------------------

const LIST = ok({ calendarList: true, calendars: [
  { id: "principal", summary: "Agenda principal", primary: true, selected: true },
  { id: "sport", summary: "Sport", primary: false, selected: false },
] });

test("opening the choice: one « calendars » call without a choice, names as text", async () => {
  const { link, api } = setup({ answers: { status: STATUS_ACTIVE, calendars: LIST } });
  await link.openSettings(USER).status;
  const r = await link.loadCalendars(USER);
  assert.deepEqual(api.of("calendars"), [{ action: "calendars", params: {}, userId: USER }]);
  assert.deepEqual(r.calendars.calendars.map((c) => c.name), ["Agenda principal", "Sport"]);
});

test("the list cannot be read: a message; a 409 « needs_reconnect » turns the block to « Reconnecter »", async () => {
  const { link, cache } = setup({ answers: { status: STATUS_ACTIVE, calendars: { status: 409, body: { error: "needs_reconnect" }, retryAfter: null } } });
  await link.openSettings(USER).status;
  const r = await link.loadCalendars(USER);
  assert.equal(r.calendars, undefined);
  assert.equal(link.snapshot().message, SETTINGS_TEXTS.reconnect);
  assert.equal(link.view({}).state, "reconnect");
  assert.equal(cache.saved.at(-1).link.status, "reconnect");
});

test("saving a choice: the server's selection back, the count updated and saved, no « status »", async () => {
  const { link, api, cache } = setup({ answers: { status: STATUS_ACTIVE, calendars: (p) => ok({ ok: true, selected: p.selected }) } });
  await link.openSettings(USER).status;
  const r = await link.saveCalendars(USER, ["principal", "sport"]);
  assert.deepEqual(r.selected, ["principal", "sport"]);
  assert.equal(link.view({}).count, "2 agendas choisis");
  assert.deepEqual(cache.saved.at(-1), { userId: USER, link: { status: "active", calendarList: true, selectedCount: 2 } });
  assert.equal(api.of("status").length, 1, "pas de relecture de status après un enregistrement");
});

test("saving a choice fails: no selection back, a message, nothing saved", async () => {
  const { link, cache } = setup({ answers: { status: STATUS_ACTIVE, calendars: { status: 503, body: {}, retryAfter: null } } });
  await link.openSettings(USER).status;
  const before = cache.saved.length;
  const r = await link.saveCalendars(USER, ["principal", "sport"]);
  assert.equal(r.selected, undefined);
  assert.match(link.snapshot().message, /ne répond pas/i);
  assert.equal(cache.saved.length, before);
});

test("no two crossing saves: a save while one is under way is refused without a call", async () => {
  const { link, api } = setup({ answers: { status: STATUS_ACTIVE, calendars: "hold" } });
  await link.openSettings(USER).status;
  const first = link.saveCalendars(USER, ["principal", "sport"]);
  const second = link.saveCalendars(USER, ["principal"]);
  await flush();
  assert.equal(api.of("calendars").length, 1, "un seul envoi");
  assert.deepEqual(await Promise.race([second, flush().then(() => "toujours en attente")]), { busy: true });
  api.held[0].resolve(ok({ ok: true, selected: ["principal", "sport"] }));
  await first;
});

test("an empty choice is never sent (the last agenda stays ticked)", async () => {
  const { link, api } = setup({ answers: { status: STATUS_ACTIVE } });
  await link.openSettings(USER).status;
  const r = await link.saveCalendars(USER, []);
  assert.equal(r.message, SETTINGS_TEXTS.keepOneCalendar);
  assert.equal(api.of("calendars").length, 0);
});

// --- Changements signalés à l'écran ---------------------------------------------------------------

test("every change of state is signalled to the screen", async () => {
  const { link, changes } = setup({ answers: { start: ok({ url: GOOGLE }), status: STATUS_ACTIVE } });
  const before = changes();
  await link.openSettings(USER).status;
  await link.start(USER);
  link.cameBack();
  assert.ok(changes() >= before + 3);
});

// --- Rien ne fuit -----------------------------------------------------------------------------------------

test("nothing is written to the console, whatever happens", async () => {
  const seen = [];
  const names = ["log", "info", "warn", "error", "debug", "trace"];
  const original = Object.fromEntries(names.map((n) => [n, console[n]]));
  for (const n of names) console[n] = (...args) => { seen.push(args); };
  try {
    const { link } = setup({ stored: granted(), answers: { finish: { error: "network" }, status: { error: "timeout" } } });
    link.takeReturn();
    await link.sessionVerified(USER);
    await link.openSettings(USER).status;
    const broken = { read: async () => { throw new Error("base"); }, saveLink: async () => { throw new Error("base"); }, clear: async () => { throw new Error("base"); } };
    const b = setup({ stored: granted(), cache: broken, answers: { finish: FINISH_OK, status: STATUS_ACTIVE, unlink: ok({ linked: false, revoked: true }) } });
    b.link.takeReturn();
    await b.link.sessionVerified(USER);
    await b.link.openSettings(USER).status;
    await b.link.unlink(USER);
  } finally {
    for (const n of names) console[n] = original[n];
  }
  assert.deepEqual(seen, []);
});

test("agendaLink.js: no console, no localStorage, no screen, and the return is read only through takeAgendaReturn", () => {
  const source = readFileSync(new URL("./agendaLink.js", import.meta.url), "utf8")
    .split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
  for (const forbidden of [/\bconsole\./, /localStorage/, /\bdocument\b/, /innerHTML/, /getItem\(/]) assert.doesNotMatch(source, forbidden);
  assert.match(source, /takeAgendaReturn\(/);
});

// --- Avec la vraie copie locale (storage.js, IndexedDB factice) ------------------------------------

test("with the real local copy: finish stamps the link with the account, and another account sees nothing", async () => {
  globalThis.indexedDB = fakeIndexedDB();
  const { getAgendaCache, saveAgendaLink, clearAgendaCache } = await import("./storage.js");
  const cache = { read: getAgendaCache, saveLink: saveAgendaLink, clear: clearAgendaCache };
  const { link } = setup({ stored: granted(), cache, answers: { finish: FINISH_OK } });
  link.takeReturn();
  await link.sessionVerified(USER);
  assert.deepEqual(await getAgendaCache(USER), { status: "active", calendarList: true, selectedCount: null, fetchedAt: null, days: null });
  assert.equal(await getAgendaCache(OTHER), null);
  assert.equal(await getAgendaCache(USER), null, "lue par un autre compte, la copie a été effacée");
});
