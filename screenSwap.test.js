import { test } from "node:test";
import assert from "node:assert/strict";
import { showAfterLoading, settlesWithin, createMenuSwap, LOADING_DELAY_MS, FLUSH_WAIT_MS, AGENDA_STATUS_WAIT_MS, AGENDA_COPY_WAIT_MS } from "./screenSwap.js";

// Minuteurs factices : le temps n'avance que quand le test le dit.
function fakeTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map();
  return {
    setTimeout(fn, ms) { const id = next++; pending.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    async advance(ms) {
      now += ms;
      for (const [id, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now) { pending.delete(id); t.fn(); }
      }
      await new Promise((ok) => setImmediate(ok));
    },
  };
}

// Un écran factice : la « lecture » se termine quand le test le décide.
function screen({ wanted = () => true, immediately = false } = {}) {
  const timers = fakeTimers();
  const log = [];
  let loadingVisible = false;
  let finish;
  const work = () => new Promise((ok, ko) => { finish = { ok, ko }; });
  const options = {
    wanted, immediately, timers,
    showLoading: () => { loadingVisible = true; log.push("Chargement…"); },
    stillLoading: () => loadingVisible,
    giveUp: () => { loadingVisible = false; log.push("abandon"); },
  };
  const draw = () => { loadingVisible = false; log.push("écran complet"); };
  return { timers, log, work, options, draw, finish: () => finish };
}

test("les délais : « Chargement… » à 300 ms, envoi attendu 2 s au plus", () => {
  assert.equal(LOADING_DELAY_MS, 300);
  assert.equal(FLUSH_WAIT_MS, 2000);
});

test("Réglages : la réponse « status » de l'agenda est attendue 300 ms au plus, puis le bloc se dessine sans elle", async () => {
  assert.equal(AGENDA_STATUS_WAIT_MS, 300);
  const timers = fakeTimers();
  const never = new Promise(() => {});
  const waited = settlesWithin(never, AGENDA_STATUS_WAIT_MS, timers);
  let result = null;
  waited.then((v) => { result = v; });
  await timers.advance(AGENDA_STATUS_WAIT_MS - 1);
  assert.equal(result, null, "encore en attente à 299 ms");
  await timers.advance(1);
  assert.equal(result, false, "à 300 ms : on dessine sans la réponse");
});

test("Aujourd'hui : la copie locale de l'agenda est attendue 300 ms au plus (Q2), puis l'écran se dessine sans elle", async () => {
  assert.equal(AGENDA_COPY_WAIT_MS, 300);
  const timers = fakeTimers();
  const never = new Promise(() => {});
  const waited = settlesWithin(never, AGENDA_COPY_WAIT_MS, timers);
  let result = null;
  waited.then((v) => { result = v; });
  await timers.advance(AGENDA_COPY_WAIT_MS - 1);
  assert.equal(result, null, "encore en attente à 299 ms");
  await timers.advance(1);
  assert.equal(result, false, "à 300 ms : on dessine sans la copie");
});

test("lecture rapide : jamais de « Chargement… », l'écran arrive en un coup", async () => {
  const s = screen();
  const done = showAfterLoading(async () => { await s.work(); s.draw(); return "dessiné"; }, s.options);
  await s.timers.advance(100);
  s.finish().ok();
  assert.equal(await done, "dessiné");
  await s.timers.advance(1000);
  assert.deepEqual(s.log, ["écran complet"]);
});

test("lecture lente : « Chargement… » une seule fois à 300 ms, puis l'écran complet", async () => {
  const s = screen();
  const done = showAfterLoading(async () => { await s.work(); s.draw(); }, s.options);
  await s.timers.advance(299);
  assert.deepEqual(s.log, []);
  await s.timers.advance(1);
  await s.timers.advance(2000);
  assert.deepEqual(s.log, ["Chargement…"]);
  s.finish().ok();
  await done;
  assert.deepEqual(s.log, ["Chargement…", "écran complet"]);
});

test("autre écran demandé pendant la lecture : ni « Chargement… », ni abandon", async () => {
  let current = true;
  const s = screen({ wanted: () => current });
  const done = showAfterLoading(async () => { await s.work(); if (current) s.draw(); }, s.options);
  await s.timers.advance(100);
  current = false;
  await s.timers.advance(500);
  s.finish().ok();
  await done;
  assert.deepEqual(s.log, []);
});

test("lecture en erreur après « Chargement… » : il ne reste pas, l'erreur remonte", async () => {
  const s = screen();
  const done = showAfterLoading(async () => { await s.work(); s.draw(); }, s.options);
  await s.timers.advance(400);
  s.finish().ko(new Error("réseau"));
  await assert.rejects(done, /réseau/);
  assert.deepEqual(s.log, ["Chargement…", "abandon"]);
});

test("rien d'autre à l'écran : « Chargement… » tout de suite, une seule fois", async () => {
  const s = screen({ immediately: true });
  const done = showAfterLoading(async () => { await s.work(); s.draw(); }, s.options);
  await s.timers.advance(1000);
  s.finish().ok();
  await done;
  assert.deepEqual(s.log, ["Chargement…", "écran complet"]);
});

test("settlesWithin : vrai si terminé à temps (même en erreur), faux sinon, sans rien annuler", async () => {
  const timers = fakeTimers();
  assert.equal(await settlesWithin(Promise.resolve(), 10, timers), true);
  assert.equal(await settlesWithin(Promise.reject(new Error("x")), 10, timers), true);
  let finished = false;
  let release;
  const slow = new Promise((ok) => { release = ok; }).then(() => { finished = true; });
  const waited = settlesWithin(slow, 2000, timers);
  await timers.advance(2000);
  assert.equal(await waited, false);
  release();
  await slow;
  assert.equal(finished, true, "la promesse a continué après le délai");
});

// Menu : fermé À LA FIN du changement d'écran, jamais avant ; un geste pendant l'attente est ignoré.
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, ko) => { resolve = ok; reject = ko; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((ok) => setImmediate(ok));

test("menu : reste ouvert pendant le changement d'écran, se ferme juste après", async () => {
  const log = [];
  const menu = createMenuSwap(() => log.push("menu fermé"));
  const work = deferred();
  const running = menu.run(() => { log.push("écran demandé"); return work.promise.then(() => log.push("écran dessiné")); });
  await tick();
  assert.deepEqual(log, ["écran demandé"]);
  assert.equal(menu.pending, true);
  work.resolve();
  await running;
  assert.deepEqual(log, ["écran demandé", "écran dessiné", "menu fermé"]);
  assert.equal(menu.pending, false);
});

test("menu : fermé aussi quand la lecture échoue, et plus jamais bloqué", async () => {
  let closed = 0;
  const menu = createMenuSwap(() => { closed++; });
  await assert.rejects(menu.run(() => Promise.reject(new Error("lecture en échec"))), /lecture en échec/);
  assert.equal(closed, 1);
  assert.equal(menu.pending, false);
  await menu.run(async () => {});
  assert.equal(closed, 2);
});

test("menu : un second choix pendant l'attente est ignoré (rien lancé, rien modifié)", async () => {
  let started = 0;
  let closed = 0;
  const menu = createMenuSwap(() => { closed++; });
  const work = deferred();
  const first = menu.run(() => { started++; return work.promise; });
  await menu.run(() => { started++; return Promise.resolve(); });
  assert.equal(started, 1, "le second choix n'a même pas démarré");
  assert.equal(closed, 0, "et il n'a pas fermé le menu");
  work.resolve();
  await first;
  assert.equal(closed, 1);
  await menu.run(() => { started++; return Promise.resolve(); });
  assert.equal(started, 2, "un nouveau choix est possible après l'arrivée");
});
