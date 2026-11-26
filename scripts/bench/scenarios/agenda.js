// Scénario « Agenda Google », publication 1 : liaison, retour de Google,
// bandeau « Aujourd'hui dans l'agenda » en LECTURE SEULE, copie locale.
// Écrit AVANT le code de l'app : il doit échouer sur la v45 (aucune liaison,
// aucun bandeau), puis passer quand la publication 1 est faite.
//
// Les 15 points sont indépendants (un compte neuf chacun) ; tous sont joués,
// et le scénario échoue à la fin avec la liste de ceux qui ont échoué.
//   1. Sans lien : aucun bandeau, aucun appel à la fonction ni à Google sur
//      « Aujourd'hui », de toute la session (Réglages : un appel « status » au plus).
//   2. Lier : départ vers le (faux) Google avec un state ; au retour, adresse
//      propre, un seul « finish », Réglages avec « lié », toujours connecté.
//   3. Refus total (access_denied) : aucun « finish », message, toujours connecté.
//   4. Refus partiel : liste refusée -> agenda principal seul, avec message ;
//      événements refusés -> rien de lié, message. Avant de lier : rappel de
//      cocher les deux cases.
//   5. State mauvais, expiré ou réutilisé : refus, message, lien intact.
//   6. Lié : bandeau dès la première image d'« Aujourd'hui » (copie locale),
//      hauteur identique et aucun saut quand la réponse arrive ; fonction
//      lente, bloquée, coupée ou en erreur : « Aujourd'hui » aussi rapide que
//      sans panne, « copie de HH:MM », aucune erreur ; couleurs de :root.
//   7. Hors-ligne (appareil hors réseau, comme le mode avion, dès l'accueil) :
//      dernière copie, aucun appel. La fonction agenda en panne avec le réseau
//      présent relève du point 6.
//   8. À reconnecter : « Reconnecter » d'au moins 44 px (320, 375, 390), pas en
//      rouge, et qui relance la liaison.
//   9. Titres hostiles : affichés comme du TEXTE, aucune balise créée, une
//      ligne par événement, hauteurs inchangées.
//  10. Bascule Aujourd'hui / Demain : jour choisi au dépliage (Demain à partir
//      de 20:00) ; ligne repliée avec le jour écrit, même règle, choisie à
//      chaque arrivée sur « Aujourd'hui » ; jamais de changement sous les yeux
//      (19:59 -> 20:01 sans changement d'écran) ; ligne « Aujourd'hui » dépliée
//      après 20:00 : dépliage sur Demain, et la ligne s'aligne (c'est un geste).
//  11. Compte A puis compte B (déconnexion en ligne, puis hors-ligne) : rien de
//      l'agenda de A, ni affiché, ni dans la page, ni dans la base locale.
//  12. Délier : un seul « unlink », bandeau disparu, copie locale effacée, plus
//      aucun appel ensuite.
//  13. Choix des agendas : les Réglages disent « N agendas choisis », sans
//      noms et sans appel « calendars » ; le bouton du choix (44 px) fait UN
//      appel « calendars » (la liste, noms compris) ; une case enregistrée sans
//      redessin, confirmation ; échec : la case reprend son état, pas de
//      confirmation.
//  14. Lecture refusée par la limite du serveur (429, Retry-After) : avec une
//      copie, elle reste affichée (« copie de HH:MM ») ; sans copie (autre
//      appareil dans la même minute), un message neutre. Aucune erreur, pas de
//      rouge, pas de nouvel essai en rafale.
//  15. « status » lent (5 s), lien existant, aucune copie sur l'appareil : les
//      Réglages arrivent sans attendre la fonction (moins de 1 s), avec la ligne
//      neutre (jamais « Pas encore lié ») ; à la réponse, le bloc passe à « Lié… »
//      sur place (ni l'écran ni le bloc redessinés), un seul « status ».
//
// CONTRAT D'INTERFACE (l'app devra le suivre) :
//   Bandeau : #agenda-block (élément gardé d'un rendu à l'autre, sous la
//   routine) ; dedans .agenda-toggle (ligne repliée, bouton, aria-expanded),
//   .agenda-summary (texte de la ligne repliée : le jour écrit, puis le nombre
//   d'événements), .agenda-copy (« copie de HH:MM »), .agenda-day[data-day=
//   "today"|"tomorrow"] (aria-pressed), .agenda-list (zone de hauteur fixe),
//   .agenda-event > .agenda-event-time + .agenda-event-title, .agenda-reconnect,
//   .agenda-note (message neutre, visible dans la ligne repliée, quand il n'y a
//   rien à montrer : lecture refusée ou impossible, sans copie).
//   Réglages : #agenda-settings ; #agenda-link, #agenda-link-hint, #agenda-reconnect,
//   #agenda-unlink, #agenda-status (role="status"), #agenda-calendars-count
//   (« N agendas choisis », d'après status, sans noms), #agenda-calendars-open
//   (bouton qui ouvre le choix et fait l'appel « calendars » sans choix),
//   #agenda-calendars avec input[type=checkbox][data-calendar-id],
//   #agenda-calendars-status.
// Le banc ne parle jamais à Google : voir fakeGoogle.js et fakeAgenda.js.
import { randomUUID } from "node:crypto";
import { AGENDA_RETURN_PATH } from "../fakeGoogle.js";
import { SETTINGS_TEXTS } from "../../../agendaLogic.js";

export const name = "Agenda Google (P1) : liaison, bandeau en lecture seule, copie locale";

const PASSWORD = "mot-de-passe-du-banc"; // n'existe que dans le faux serveur
const WIDTHS = [320, 375, 390];
const MIN_TOUCH = 44;
const SHORT = 6000;
const STATUS_SLOW_MS = 5000; // point 15 : fonction agenda lente
const SETTINGS_MAX_MS = 1000; // point 15 : Réglages affichés avant ce délai
const SAVED_SWITCH = "Ce réglage est enregistré.";
const CLOCK_KEY = "__benchClockOffset";
const q = JSON.stringify;

// --- Instruments de la page (avant le code de l'app) -------------------------
// Horloge réglable (décalage lu dans sessionStorage au chargement, modifiable
// à chaud), et relevé de chaque appel à la fonction « agenda » fait par la page.
const INSTRUMENT = `(() => {
  let start = 0;
  try { start = Number(sessionStorage.getItem(${q(CLOCK_KEY)})) || 0; } catch (_e) {}
  globalThis.${CLOCK_KEY} = start;
  const RealDate = Date;
  const off = () => globalThis.${CLOCK_KEY};
  globalThis.Date = new Proxy(RealDate, {
    construct: (t, args) => (args.length ? new t(...args) : new t(t.now() + off())),
    apply: (t) => new t(t.now() + off()).toString(),
    get: (t, prop) => (prop === "now" ? () => t.now() + off() : Reflect.get(t, prop)),
  });
  window.__agendaCalls = [];
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/functions/v1/agenda")) {
        let action = null;
        try { action = JSON.parse(init && typeof init.body === "string" ? init.body : "{}").action ?? null; } catch (_e) {}
        window.__agendaCalls.push({ action, at: performance.now() });
      }
    } catch (_e) {}
    return realFetch.apply(this, arguments);
  };
})()`;

// Première image où « Aujourd'hui » est affiché : le bandeau y est-il ?
const FIRST_MAIN = `(() => {
  window.__firstMain = null;
  const look = () => {
    const app = document.getElementById("app"), mv = document.getElementById("main-view");
    if (app && mv && !app.hidden && mv.dataset.view === "main") {
      const b = document.getElementById("agenda-block");
      const h = b ? b.getBoundingClientRect().height : 0;
      window.__firstMain = { block: !!b && !b.hidden && h > 0, height: h, summary: b?.querySelector(".agenda-summary")?.textContent ?? null };
      return;
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
})()`;

// --- Lectures de la page -----------------------------------------------------

const isMain = `(() => !document.getElementById("app").hidden && document.getElementById("main-view").dataset.view === "main")()`;
const isSettings = `(() => !document.getElementById("app").hidden && document.getElementById("main-view").dataset.view === "settings" && document.getElementById("menu-panel").hidden)()`;
const signedIn = `(() => document.getElementById("auth").hidden && Object.keys(localStorage).some((k) => k.startsWith("sb-")))()`;

const BLOCK = `(() => {
  const b = document.getElementById("agenda-block");
  if (!b) return { shown: false, exists: false };
  const r = b.getBoundingClientRect();
  const text = (sel) => b.querySelector(sel)?.textContent.trim() ?? null;
  return {
    exists: true,
    shown: !b.hidden && r.height > 0 && getComputedStyle(b).display !== "none",
    height: r.height, top: r.top,
    summary: text(".agenda-summary"), copy: text(".agenda-copy"),
    expanded: b.querySelector(".agenda-toggle")?.getAttribute("aria-expanded") ?? null,
    titles: [...b.querySelectorAll(".agenda-event-title")].map((e) => e.textContent),
    rows: b.querySelectorAll(".agenda-event").length,
    pressed: [...b.querySelectorAll(".agenda-day")].filter((d) => d.getAttribute("aria-pressed") === "true").map((d) => d.dataset.day),
    listHeight: b.querySelector(".agenda-list")?.getBoundingClientRect().height ?? null,
  };
})()`;

// Tout le texte de la base locale (IndexedDB), toutes bases et rangements confondus.
const LOCAL_DB_TEXT = `(async () => {
  const out = [];
  for (const info of await indexedDB.databases()) {
    const db = await new Promise((ok, ko) => { const r = indexedDB.open(info.name); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
    for (const store of db.objectStoreNames) {
      const rows = await new Promise((ok) => { const r = db.transaction(store, "readonly").objectStore(store).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok([]); });
      out.push(JSON.stringify(rows));
    }
    db.close();
  }
  return out.join(" ");
})()`;

const pageCalls = (page) => page.evaluate("(window.__agendaCalls || []).map((c) => c.action)");

// --- Gestes ------------------------------------------------------------------

async function resetBrowser(page, appOrigin) {
  await page.goto(`${appOrigin}/__bench/probe.html`);
  await page.evaluate(`(async () => {
    localStorage.clear();
    sessionStorage.clear();
    for (const db of await indexedDB.databases()) {
      await new Promise((done) => { const req = indexedDB.deleteDatabase(db.name); req.onsuccess = req.onerror = req.onblocked = done; });
    }
    return true;
  })()`);
}

async function signIn(page, email) {
  await page.waitFor(`!document.getElementById("auth").hidden`, { timeout: 15000, label: "l'écran de connexion" });
  // Champs vidés d'abord (comme « En un coup ») : l'adresse du compte
  // précédent peut y être restée.
  await page.evaluate(`document.getElementById("auth-email").value = ""; document.getElementById("auth-password").value = ""; true`);
  await page.tapSelector("#auth-email");
  await page.typeText(email);
  await page.tapSelector("#auth-password");
  await page.typeText(PASSWORD);
  await page.tapSelector("#auth-signin");
}

// Accueil -> « Aujourd'hui », en passant les écrans éventuels (routine, « À reprendre »).
async function toMain(page) {
  await page.waitFor(`(() => {
    const shown = (id) => !document.getElementById(id).hidden;
    if (shown("welcome")) { const b = document.getElementById("welcome-continue"); if (!b.disabled) b.click(); }
    if (shown("routine")) document.getElementById("routine-skip").click();
    if (shown("reprise")) document.querySelector("#reprise [data-exit]")?.click();
    return shown("app") && document.getElementById("main-view").dataset.view === "main";
  })()`, { timeout: 20000, label: "« Aujourd'hui »" });
}

async function openSettings(page) {
  await page.tapSelector("#menu-toggle");
  await page.waitFor(`!document.getElementById("menu-panel").hidden`, { label: "le menu" });
  await page.tapSelector("#nav-settings");
  await page.waitFor(isSettings, { timeout: 10000, label: "les Réglages" });
}

async function closeToMain(page) {
  await page.tapSelector("#app footer.screen-footer [data-close]");
  await page.waitFor(isMain, { timeout: 10000, label: "« Aujourd'hui » après « Fermer »" });
}

async function agendaSection(page) {
  await page.waitFor(`!!document.getElementById("agenda-settings")`, { timeout: SHORT, label: "la section Agenda des Réglages (#agenda-settings)" });
}

// Recharge l'app (même onglet : la session et la copie locale restent).
async function reload(page, appOrigin) {
  await page.goto(`${appOrigin}/`);
}

async function waitBlock(page, label = "le bandeau « Aujourd'hui dans l'agenda » (#agenda-block)") {
  await page.waitFor(`${BLOCK}.shown`, { timeout: SHORT, label });
  return page.evaluate(BLOCK);
}

// « Lier » (ou « Reconnecter ») : départ vers le faux Google, retour dans l'app,
// jusqu'aux Réglages avec un message.
async function linkFromSettings(page, selector = "#agenda-link") {
  await page.waitFor(`!!document.querySelector(${q(selector)})`, { timeout: SHORT, label: `le bouton ${selector}` });
  await page.tapSelector(selector);
  await page.waitFor(`(() => {
    const s = document.getElementById("agenda-status");
    return ${isSettings} && !!s && s.textContent.trim().length > 0;
  })()`, { timeout: 20000, label: "le retour de Google dans les Réglages, avec un message (#agenda-status)" });
  return page.evaluate(`document.getElementById("agenda-status").textContent.trim()`);
}

// Horloge de la page : HIER à hh:mm (toujours dans le passé, pour que le jeton
// de session reste valable). Le jour vu par l'app est donc « hier ».
function offsetTo(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const target = new Date();
  target.setDate(target.getDate() - 1);
  target.setHours(h, m, 0, 0);
  return target.getTime() - Date.now();
}
async function setClock(page, hhmm) {
  const offset = hhmm ? offsetTo(hhmm) : 0;
  await page.evaluate(`(() => { sessionStorage.setItem(${q(CLOCK_KEY)}, ${q(String(offset))}); globalThis.${CLOCK_KEY} = ${offset}; return true; })()`);
}

// Horloge de la page AUJOURD'HUI à hh:mm, pour tout un point : même variable que
// setClock, mais posée au début de chaque nouvelle page (resetBrowser vide
// sessionStorage). Jamais dans le futur, pour la même raison qu'offsetTo (le jeton
// de session) : avant hh:mm, l'heure réelle reste. Renvoie de quoi la retirer.
async function pinClockToday(page, hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const target = new Date();
  target.setHours(h, m, 0, 0);
  const offset = Math.min(0, target.getTime() - Date.now());
  return page.addInitScript(`globalThis.${CLOCK_KEY} = ${offset};`);
}

// Points qui attendent les événements du jour : sans horloge réglée, ils
// échoueraient après 20:00 (l'app montre alors Demain, voir le point 10).
const TODAY_AT_14H = new Set([6, 7, 9, 11, 14]);

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function seedTask(fake, userId, text) {
  const now = new Date().toISOString();
  fake.db.tasks.push({ id: randomUUID(), user_id: userId, text, urgent: null, important: null, important_since: null, done: false, reminder_time: null, created_at: now, completed_at: null, updated_at: now });
}

// Routine du jour déjà « passée » : l'entrée dans l'app va droit à « Aujourd'hui ».
function seedRoutineSkipped(fake, userId, date = localDate()) {
  fake.db.daily_routines.push({ user_id: userId, local_date: date, checks: { skipped: true }, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
}

// Compte neuf, connecté, sur « Aujourd'hui ».
async function freshSession({ page, fake, appOrigin }, tag, { linked = false, events = null, calendars } = {}) {
  const email = `agenda-${tag}@example.test`;
  const user = fake.seedUser({ email, password: PASSWORD });
  if (linked) fake.agenda.link(user.id, calendars ? { calendars } : {});
  if (events) fake.agenda.setEvents(user.id, events);
  await resetBrowser(page, appOrigin);
  await reload(page, appOrigin);
  await signIn(page, email);
  await toMain(page);
  return { user, email };
}

// L'appareil apprend le lien en ouvrant les Réglages (plan, question 3), puis revient.
async function learnLinkThroughSettings(page) {
  await openSettings(page);
  await agendaSection(page);
  await closeToMain(page);
}

const EVENTS = [
  { id: "e1", calendarId: "principal", day: 0, start: "09:00", end: "09:30", title: "Café" },
  { id: "e2", calendarId: "principal", day: 0, start: "14:30", end: "15:00", title: "Dentiste" },
  { id: "e3", calendarId: "principal", day: 1, start: "08:00", end: "08:15", title: "Train" },
];

// Entrée dans l'app chronométrée dans la page : « Commencer » -> « Aujourd'hui »,
// en passant « À reprendre » s'il apparaît (comme toMain).
const TIMED_ENTRY = `new Promise((done) => {
  const t0 = performance.now();
  let loading = false;
  document.getElementById("welcome-continue").click();
  const tick = () => {
    if (!document.getElementById("screen-loading").hidden) loading = true;
    if (!document.getElementById("reprise").hidden) document.querySelector("#reprise [data-exit]")?.click();
    if (${isMain}) return done({ ms: performance.now() - t0, loading });
    if (performance.now() - t0 > 10000) return done({ ms: Infinity, loading });
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})`;

async function timedEntry(page, appOrigin) {
  await reload(page, appOrigin);
  await page.waitFor(`!document.getElementById("welcome").hidden && !document.getElementById("welcome-continue").disabled`, { timeout: 15000, label: "l'accueil" });
  return page.evaluate(TIMED_ENTRY);
}

// Couleurs calculées du bandeau : toutes doivent venir des variables de :root.
const PALETTE_CHECK = `(() => {
  const probe = document.createElement("span");
  document.body.appendChild(probe);
  const rgb = (value) => { probe.style.color = ""; probe.style.color = value; return getComputedStyle(probe).color; };
  const rootStyle = getComputedStyle(document.documentElement);
  const allowed = new Set(["rgba(0, 0, 0, 0)", "transparent"]);
  for (let i = 0; i < rootStyle.length; i++) {
    const name = rootStyle[i];
    if (name.startsWith("--")) allowed.add(rgb(rootStyle.getPropertyValue(name).trim()));
  }
  const errorColor = rgb(rootStyle.getPropertyValue("--error").trim());
  probe.remove();
  const off = [], red = [];
  const block = document.getElementById("agenda-block");
  for (const el of [block, ...block.querySelectorAll("*")]) {
    const s = getComputedStyle(el);
    for (const prop of ["color", "background-color", "border-top-color", "border-bottom-color"]) {
      const v = s[prop.replace(/-([a-z])/g, (_m, c) => c.toUpperCase())];
      if (prop.startsWith("border") && s[prop.replace("color", "width").replace(/-([a-z])/g, (_m, c) => c.toUpperCase())] === "0px") continue;
      if (!allowed.has(v)) off.push(el.className + " " + prop + " " + v);
      if (v === errorColor) red.push(el.className + " " + prop);
    }
  }
  return { off: off.slice(0, 5), offCount: off.length, red };
})()`;

// --- Le scénario -------------------------------------------------------------

export async function run({ page, fake, appOrigin, log }) {
  const problems = [];
  const removeInstrument = await page.addInitScript(INSTRUMENT);
  // Sans service worker, navigator.serviceWorker.ready ne répond jamais : sans
  // PushManager, l'écran Réglages sait que l'appareil n'est pas abonné.
  const restorePush = await page.addInitScript("delete window.PushManager;");

  async function point(n, label, body) {
    fake.agenda.reset();
    fake.setMode("online");
    fake.setDelay(0);
    let removeClock = null;
    try {
      if (TODAY_AT_14H.has(n)) removeClock = await pinClockToday(page, "14:00");
      await body();
      log(`point ${n} — ${label} : OK`);
    } catch (err) {
      const reason = err.message.split("\n")[0];
      problems.push(`point ${n} — ${label} : ${reason}`);
      log(`point ${n} — ${label} : ÉCHEC — ${reason}`);
    } finally {
      fake.agenda.reset();
      fake.setMode("online");
      fake.setDelay(0);
      await page.setOffline(false).catch(() => {});
      await page.resize(390).catch(() => {});
      // Horloge remise à zéro : plus posée sur les nouvelles pages, et nulle sur
      // la page ouverte (comme à la fin du scénario).
      if (removeClock) {
        await removeClock().catch(() => {});
        await setClock(page, null).catch(() => {});
      }
    }
  }

  const ctx = { page, fake, appOrigin };
  const must = (condition, message) => { if (!condition) throw new Error(message); };

  try {
    // 1. Sans lien.
    await point(1, "sans lien : aucun bandeau, aucun appel", async () => {
      await freshSession(ctx, "p1");
      await new Promise((ok) => setTimeout(ok, 1000));
      await page.tapSelector("#menu-toggle");
      await page.waitFor(`!document.getElementById("menu-panel").hidden`, { label: "le menu" });
      await page.tapSelector("#nav-history");
      await page.waitFor(`document.getElementById("main-view").dataset.view === "history"`, { label: "l'Historique" });
      await closeToMain(page);
      await page.evaluate(`document.dispatchEvent(new Event("visibilitychange")), true`);
      await reload(page, appOrigin);
      await toMain(page);
      await new Promise((ok) => setTimeout(ok, 1000));
      const block = await page.evaluate(BLOCK);
      must(!block.shown, "un bandeau d'agenda est affiché alors que rien n'est lié");
      must(fake.agenda.calls.length === 0, `${fake.agenda.calls.length} appel(s) à la fonction agenda sans lien`);
      must((await pageCalls(page)).length === 0, "la page a tenté d'appeler la fonction agenda sans lien");
      must(fake.agenda.googleHits.length === 0, "passage par l'écran d'accord Google sans action");
      await openSettings(page);
      await new Promise((ok) => setTimeout(ok, 500));
      const inSettings = fake.agenda.calls.map((c) => c.action);
      must(inSettings.length <= 1 && inSettings.every((a) => a === "status"), `Réglages : appels inattendus (${inSettings.join(", ")})`);
      must(fake.agenda.googleHits.length === 0, "les Réglages sont passés par Google");
    });

    // 2. Lier.
    await point(2, "lier : retour propre, un seul « finish », toujours connecté", async () => {
      const { user } = await freshSession(ctx, "p2");
      await openSettings(page);
      await agendaSection(page);
      const message = await linkFromSettings(page);
      must(/li[ée]/i.test(message), `message après la liaison : « ${message} »`);
      must(fake.agenda.googleHits.length === 1, `${fake.agenda.googleHits.length} passage(s) par le faux Google (1 attendu)`);
      must(Boolean(fake.agenda.googleHits[0]?.params.state), "départ vers Google sans state");
      must(fake.agenda.callsOf("finish").length === 1, `${fake.agenda.callsOf("finish").length} appel(s) « finish » (1 attendu)`);
      const where = await page.evaluate("({ path: location.pathname, search: location.search, hash: location.hash })");
      must(where.search === "" && where.hash === "", `adresse pas nettoyée : ${where.search}${where.hash}`);
      must(!where.path.endsWith(AGENDA_RETURN_PATH), "la page de retour est restée affichée");
      must(await page.evaluate(signedIn), "plus connecté après le retour de Google");
      must(fake.agenda.connection(user.id)?.status === "active", "le serveur n'a pas enregistré le lien");
    });

    // 3. Refus total.
    await point(3, "refus total (access_denied) : aucun « finish », toujours connecté", async () => {
      const { user } = await freshSession(ctx, "p3");
      await openSettings(page);
      await agendaSection(page);
      fake.agenda.setConsent("denied");
      const message = await linkFromSettings(page);
      must(/annul|refus/i.test(message), `message après le refus : « ${message} »`);
      must(fake.agenda.callsOf("finish").length === 0, "« finish » appelé après un refus");
      must(await page.evaluate("location.search === '' && !location.href.includes('error=')"), "adresse pas nettoyée après le refus");
      must(await page.evaluate(signedIn), "plus connecté après le refus");
      must(fake.agenda.connection(user.id) === null, "un lien existe après un refus");
      must(await page.evaluate(`!!document.getElementById("agenda-link")`), "« Lier » absent après un refus");
    });

    // 4. Refus partiel.
    await point(4, "refus partiel : agenda principal seul, ou rien sans les événements", async () => {
      const a = await freshSession(ctx, "p4a");
      await openSettings(page);
      await agendaSection(page);
      const hint = await page.evaluate(`document.getElementById("agenda-link-hint")?.textContent ?? ""`);
      must(/deux cases/i.test(hint), `pas de rappel « cocher les deux cases » avant de lier (#agenda-link-hint : « ${hint} »)`);
      fake.agenda.setConsent("partial-list");
      const messageA = await linkFromSettings(page);
      must(/agenda principal/i.test(messageA), `liste refusée : message « ${messageA} »`);
      must(fake.agenda.connection(a.user.id)?.calendarList === false, "liste refusée : pas lié à l'agenda principal seul");
      const ids = await page.evaluate(`[...document.querySelectorAll("#agenda-calendars input[data-calendar-id]")].map((i) => i.dataset.calendarId)`);
      must(!ids.includes("sport"), "liste refusée : un autre agenda que le principal est proposé");

      const b = await freshSession(ctx, "p4b");
      await openSettings(page);
      await agendaSection(page);
      fake.agenda.setConsent("partial-events");
      const messageB = await linkFromSettings(page);
      must(/événements/i.test(messageB), `événements refusés : message « ${messageB} »`);
      must(fake.agenda.connection(b.user.id) === null, "événements refusés : un lien existe");
      must(await page.evaluate(`!!document.getElementById("agenda-link")`), "événements refusés : « Lier » absent");
    });

    // 5. State mauvais, expiré, réutilisé.
    await point(5, "state mauvais, expiré ou réutilisé : refusé, message, lien intact", async () => {
      const a = await freshSession(ctx, "p5a");
      await openSettings(page);
      await agendaSection(page);
      fake.agenda.setConsent("bad-state");
      const bad = await linkFromSettings(page);
      must(/recommence|réessaie|invalide|expir/i.test(bad), `mauvais state : message « ${bad} »`);
      must(fake.agenda.callsOf("finish").length === 1, `mauvais state : ${fake.agenda.callsOf("finish").length} « finish » (1 attendu)`);
      must(fake.agenda.connection(a.user.id) === null, "mauvais state : un lien existe");

      // Expiré : le state expire pendant que « finish » est en route.
      fake.agenda.setConsent("full");
      fake.agenda.setDelay(1500);
      await page.tapSelector("#agenda-link");
      const end = Date.now() + 15000;
      while (fake.agenda.callsOf("finish").length < 2 && Date.now() < end) await new Promise((ok) => setTimeout(ok, 50));
      must(fake.agenda.callsOf("finish").length === 2, "state expiré : « finish » jamais appelé");
      fake.agenda.expireStates();
      await page.waitFor(`${isSettings} && /expir|recommence|réessaie/i.test(document.getElementById("agenda-status")?.textContent ?? "")`, { timeout: 10000, label: "le message « state expiré »" });
      must(fake.agenda.connection(a.user.id) === null, "state expiré : un lien existe");
      fake.agenda.setDelay(0);

      // Réutilisé : un lien réussi, puis le même state rejoué par Google.
      await linkFromSettings(page);
      must(fake.agenda.connection(a.user.id)?.status === "active", "le lien n'a pas été fait");
      const hit = fake.agenda.googleHits.at(-1);
      const replay = new URL(`http://faux-google.supabase.co:${fake.ports.api}${hit.path}`);
      replay.search = new URLSearchParams(hit.params).toString();
      const finishes = fake.agenda.callsOf("finish").length;
      await page.goto(replay.href);
      await page.waitFor(`${isSettings} && /recommence|réessaie|invalide|expir/i.test(document.getElementById("agenda-status")?.textContent ?? "")`, { timeout: 15000, label: "le message « state réutilisé »" });
      must(fake.agenda.callsOf("finish").length === finishes + 1, "state réutilisé : nombre de « finish » inattendu");
      must(fake.agenda.connection(a.user.id)?.status === "active", "state réutilisé : le lien existant a été cassé");
    });

    // 6. Lié : bandeau, première image, aucun saut, pannes.
    await point(6, "lié : bandeau dès la première image, stable, insensible aux pannes", async () => {
      const email = "agenda-p6@example.test";
      const user = fake.seedUser({ email, password: PASSWORD });
      fake.agenda.link(user.id);
      fake.agenda.setEvents(user.id, EVENTS);
      seedTask(fake, user.id, "Tâche témoin sous le bandeau");
      seedRoutineSkipped(fake, user.id);
      await resetBrowser(page, appOrigin);
      await reload(page, appOrigin);
      await signIn(page, email);
      await toMain(page);
      await learnLinkThroughSettings(page);
      const first = await waitBlock(page);
      must(first.height >= MIN_TOUCH, `ligne repliée de ${first.height} px (au moins ${MIN_TOUCH})`);
      must(/2/.test(first.summary ?? ""), `ligne repliée sans le nombre d'événements : « ${first.summary} »`);
      const palette = await page.evaluate(PALETTE_CHECK);
      must(palette.offCount === 0, `couleurs hors des variables de :root : ${palette.off.join(" ; ")}`);
      must(palette.red.length === 0, `rouge (--error) dans le bandeau : ${palette.red.join(" ; ")}`);

      // Première image depuis la copie locale, puis réponse lente qui change la liste.
      fake.agenda.setEvents(user.id, [...EVENTS, { id: "e4", calendarId: "principal", day: 0, start: "16:00", end: "16:30", title: "Banque" }]);
      fake.agenda.setDelay(1500);
      const removeFirst = await page.addInitScript(FIRST_MAIN);
      try {
        await timedEntry(page, appOrigin);
      } finally {
        await removeFirst();
      }
      const firstMain = await page.evaluate("window.__firstMain");
      must(firstMain?.block, "bandeau absent de la première image d'« Aujourd'hui » (copie locale non utilisée)");
      const measure = `(() => { const b = document.getElementById("agenda-block").getBoundingClientRect(); const u = document.querySelector(".unsorted-banner")?.getBoundingClientRect(); return { h: b.height, below: u ? u.top : null }; })()`;
      const before = await page.evaluate(measure);
      await page.waitFor(`/3/.test(document.querySelector("#agenda-block .agenda-summary")?.textContent ?? "")`, { timeout: 8000, label: "la réponse de l'agenda (3 événements)" });
      const after = await page.evaluate(measure);
      must(before.h === after.h, `hauteur du bandeau changée à l'arrivée de la réponse (${before.h} -> ${after.h} px)`);
      must(before.below === after.below, `saut de page à l'arrivée de la réponse (tâche de ${before.below} à ${after.below} px)`);
      fake.agenda.setDelay(0);

      // Pannes : « Aujourd'hui » aussi rapide que sans panne, dernière copie, aucune erreur.
      const base = await timedEntry(page, appOrigin);
      must(Number.isFinite(base.ms), "entrée de référence trop longue");
      for (const [mode, setup] of [["lente (3 s)", () => fake.agenda.setDelay(3000)], ["bloquée", () => fake.agenda.setMode("hang")], ["coupée", () => fake.agenda.setMode("down")], ["en erreur", () => fake.agenda.setMode("error")]]) {
        setup();
        const timed = await timedEntry(page, appOrigin);
        must(timed.ms <= base.ms + 500, `fonction ${mode} : « Aujourd'hui » en ${Math.round(timed.ms)} ms contre ${Math.round(base.ms)} ms sans panne`);
        must(timed.loading === base.loading, `fonction ${mode} : « Chargement… » ${timed.loading ? "affiché" : "absent"}, pas comme sans panne`);
        must((await page.evaluate(BLOCK)).shown, `fonction ${mode} : bandeau absent`);
        await page.waitFor(`/copie de \\d\\d:\\d\\d/.test(document.querySelector("#agenda-block .agenda-copy")?.textContent ?? "")`, { timeout: 8000, label: `« copie de HH:MM » (fonction ${mode})` });
        must(await page.evaluate(`document.getElementById("app-error").textContent === ""`), `fonction ${mode} : erreur affichée`);
        fake.agenda.setMode("online");
        fake.agenda.setDelay(0);
      }
    });

    // 7. Hors-ligne dès l'accueil (comme le mode avion). Sans service worker
    // dans le banc, la page ne se charge pas hors réseau : elle se charge,
    // puis l'appareil passe hors réseau avant « Commencer ».
    await point(7, "hors-ligne : dernière copie, aucun appel", async () => {
      const { user } = await freshSession(ctx, "p7", { linked: true, events: EVENTS });
      seedRoutineSkipped(fake, user.id);
      await learnLinkThroughSettings(page);
      await page.waitFor(`${BLOCK}.titles.length > 0 || /2/.test(${BLOCK}.summary ?? "")`, { timeout: SHORT, label: "le bandeau rempli" });
      const callsBefore = fake.agenda.calls.length;
      await reload(page, appOrigin);
      await page.waitFor(`!document.getElementById("welcome").hidden`, { timeout: 15000, label: "l'accueil" });
      await page.setOffline(true);
      await toMain(page);
      await new Promise((ok) => setTimeout(ok, 1500));
      const block = await page.evaluate(BLOCK);
      must(block.shown, "hors-ligne : bandeau absent");
      must(/copie de \d\d:\d\d/.test(block.copy ?? ""), `hors-ligne : pas de « copie de HH:MM » (« ${block.copy} »)`);
      must(/2/.test(block.summary ?? ""), `hors-ligne : la copie n'est pas affichée (« ${block.summary} »)`);
      must((await pageCalls(page)).length === 0, "hors-ligne : la page a tenté d'appeler la fonction agenda");
      must(fake.agenda.calls.length === callsBefore, "hors-ligne : appel reçu par la fonction");
    });

    // 8. À reconnecter.
    await point(8, "à reconnecter : bouton d'au moins 44 px, pas en rouge, qui relance la liaison", async () => {
      const { user } = await freshSession(ctx, "p8", { linked: true, events: EVENTS });
      fake.agenda.killToken(user.id);
      await openSettings(page);
      await agendaSection(page);
      must(await page.evaluate(`!!document.getElementById("agenda-reconnect")`), "Réglages : pas de « Reconnecter »");
      await closeToMain(page);
      await page.waitFor(`!!document.querySelector("#agenda-block .agenda-reconnect")`, { timeout: SHORT, label: "« Reconnecter » dans le bandeau" });
      for (const width of WIDTHS) {
        await page.resize(width);
        const box = await page.evaluate(`(() => { const r = document.querySelector("#agenda-block .agenda-reconnect").getBoundingClientRect(); return { w: r.width, h: r.height }; })()`);
        must(box.w >= MIN_TOUCH && box.h >= MIN_TOUCH, `« Reconnecter » de ${Math.round(box.w)} × ${Math.round(box.h)} px à ${width} px de large`);
      }
      await page.resize(390);
      const palette = await page.evaluate(PALETTE_CHECK);
      must(palette.red.length === 0, `« à reconnecter » en rouge : ${palette.red.join(" ; ")}`);
      await page.tapSelector("#agenda-block .agenda-reconnect");
      await page.waitFor(`${isSettings} && (document.getElementById("agenda-status")?.textContent.trim().length ?? 0) > 0`, { timeout: 20000, label: "le retour de la reconnexion" });
      must(fake.agenda.callsOf("start").length === 1 && fake.agenda.googleHits.length === 1, "« Reconnecter » n'a pas relancé la liaison");
      must(fake.agenda.connection(user.id)?.status === "active", "toujours « à reconnecter » après la reconnexion");
    });

    // 9. Titres hostiles.
    await point(9, "titres hostiles : du texte, aucune balise, hauteurs inchangées", async () => {
      const { user } = await freshSession(ctx, "p9", { linked: true, events: EVENTS });
      seedRoutineSkipped(fake, user.id);
      await learnLinkThroughSettings(page);
      const calm = await waitBlock(page);
      await page.tapSelector("#agenda-block .agenda-toggle");
      await page.waitFor(`${BLOCK}.expanded === "true"`, { timeout: SHORT, label: "le bandeau déplié" });
      const calmOpen = await page.evaluate(BLOCK);
      const hostile = [
        { id: "h1", calendarId: "principal", day: 0, start: "08:00", end: "09:00", title: `<img src=x onerror="window.__xss=1">Piège` },
        { id: "h2", calendarId: "principal", day: 0, start: "10:00", end: "11:00", title: "<b>gras</b>" },
        { id: "h3", calendarId: "principal", day: 0, start: "12:00", end: "13:00", title: "A".repeat(5000) },
        { id: "h4", calendarId: "principal", day: 0, start: "15:00", end: "16:00", title: "ligne1\nligne2" },
      ];
      fake.agenda.setEvents(user.id, hostile);
      await reload(page, appOrigin);
      await toMain(page);
      await page.waitFor(`/4/.test(${BLOCK}.summary ?? "")`, { timeout: 8000, label: "les 4 événements hostiles" });
      const folded = await page.evaluate(BLOCK);
      await page.tapSelector("#agenda-block .agenda-toggle");
      await page.waitFor(`${BLOCK}.expanded === "true"`, { timeout: SHORT, label: "le bandeau déplié" });
      const open = await page.evaluate(BLOCK);
      const tags = await page.evaluate(`document.querySelectorAll("#agenda-block img, #agenda-block b, #agenda-block script").length`);
      must(tags === 0, `${tags} balise(s) créée(s) à partir des titres`);
      must(await page.evaluate("window.__xss === undefined"), "un titre a exécuté du code");
      must(open.titles.some((t) => t.includes("<img src=x")), "le titre « <img …> » n'est pas affiché comme du texte");
      must(open.rows === 4, `${open.rows} ligne(s) pour 4 événements`);
      must(folded.height === calm.height, `ligne repliée : ${calm.height} -> ${folded.height} px avec des titres hostiles`);
      must(open.height === calmOpen.height, `bandeau déplié : ${calmOpen.height} -> ${open.height} px avec des titres hostiles`);
      must(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), "la page déborde en largeur");
    });

    // 10. Bascule Aujourd'hui / Demain.
    await point(10, "bascule : Demain à partir de 20:00, jour écrit, jamais sous les yeux", async () => {
      const email = "agenda-p10@example.test";
      const user = fake.seedUser({ email, password: PASSWORD });
      fake.agenda.link(user.id);
      fake.agenda.setEvents(user.id, [
        { id: "t0", calendarId: "principal", day: 0, start: "10:30", end: "11:00", title: "Réunion" },
        { id: "t1", calendarId: "principal", day: 1, start: "08:00", end: "08:15", title: "Train" },
      ]);
      const yesterday = localDate(new Date(Date.now() - 86400000));
      seedRoutineSkipped(fake, user.id, yesterday);
      await resetBrowser(page, appOrigin);
      await reload(page, appOrigin);
      await signIn(page, email);
      await toMain(page);
      await learnLinkThroughSettings(page);
      const open = async () => {
        await page.tapSelector("#agenda-block .agenda-toggle");
        await page.waitFor(`${BLOCK}.expanded === "true"`, { timeout: SHORT, label: "le bandeau déplié" });
        return page.evaluate(BLOCK);
      };
      const at = async (hhmm) => {
        await setClock(page, hhmm);
        await reload(page, appOrigin);
        await toMain(page);
        return waitBlock(page);
      };

      const morning = await at("10:00");
      must(/aujourd'hui/i.test(morning.summary ?? ""), `10:00 : ligne repliée « ${morning.summary} » (Aujourd'hui attendu)`);
      const morningOpen = await open();
      must(morningOpen.pressed.join() === "today" && morningOpen.titles.includes("Réunion"), `10:00 : dépliage sur ${morningOpen.pressed.join() || "rien"} (Aujourd'hui attendu)`);
      for (const day of ["today", "tomorrow"]) {
        const box = await page.evaluate(`(() => { const r = document.querySelector('#agenda-block .agenda-day[data-day="${day}"]').getBoundingClientRect(); return { w: r.width, h: r.height }; })()`);
        must(box.w >= MIN_TOUCH && box.h >= MIN_TOUCH, `bouton ${day} de ${Math.round(box.w)} × ${Math.round(box.h)} px`);
      }

      const evening = await at("20:00");
      must(/demain/i.test(evening.summary ?? ""), `20:00 : ligne repliée « ${evening.summary} » (Demain attendu)`);
      const eveningOpen = await open();
      must(eveningOpen.pressed.join() === "tomorrow" && eveningOpen.titles.includes("Train"), `20:00 : dépliage sur ${eveningOpen.pressed.join() || "rien"} (Demain attendu)`);

      // 19:59, déplié sur Aujourd'hui ; l'heure passe 20:00 sans changement d'écran.
      await at("19:59");
      const beforeOpen = await open();
      must(beforeOpen.pressed.join() === "today", "19:59 : dépliage pas sur Aujourd'hui");
      await page.evaluate(`(() => { globalThis.${CLOCK_KEY} = ${offsetTo("20:01")}; document.dispatchEvent(new Event("visibilitychange")); return true; })()`);
      await new Promise((ok) => setTimeout(ok, 1000));
      const afterOpen = await page.evaluate(BLOCK);
      must(afterOpen.pressed.join() === "today" && afterOpen.titles.includes("Réunion"), "le jour a changé sous les yeux (déplié, 19:59 -> 20:01)");
      await page.tapSelector("#agenda-block .agenda-toggle");
      await page.evaluate(`document.dispatchEvent(new Event("visibilitychange")), true`);
      await new Promise((ok) => setTimeout(ok, 1000));
      const foldedAfter = await page.evaluate(BLOCK);
      must(/aujourd'hui/i.test(foldedAfter.summary ?? ""), `ligne repliée changée sous les yeux à 20:01 : « ${foldedAfter.summary} »`);
      // Un changement d'écran est une nouvelle ouverture : la règle s'applique.
      await openSettings(page);
      await closeToMain(page);
      const reopened = await page.evaluate(BLOCK);
      must(/demain/i.test(reopened.summary ?? ""), `après un changement d'écran à 20:01 : « ${reopened.summary} » (Demain attendu)`);

      // Ligne repliée sur « Aujourd'hui » (19:58), dépliée à 20:02 : le dépliage
      // s'ouvre sur Demain, et la ligne s'aligne sur lui (c'est un geste).
      const lateFolded = await at("19:58");
      must(/aujourd'hui/i.test(lateFolded.summary ?? ""), `19:58 : ligne repliée « ${lateFolded.summary} » (Aujourd'hui attendu)`);
      await page.evaluate(`(globalThis.${CLOCK_KEY} = ${offsetTo("20:02")}, true)`);
      const lateOpen = await open();
      must(lateOpen.pressed.join() === "tomorrow" && lateOpen.titles.includes("Train"), `dépliage à 20:02 sur ${lateOpen.pressed.join() || "rien"} (Demain attendu)`);
      must(/demain/i.test(lateOpen.summary ?? ""), `dépliage à 20:02 : la ligne dit encore « ${lateOpen.summary} »`);
      await page.tapSelector("#agenda-block .agenda-toggle");
      await page.waitFor(`${BLOCK}.expanded === "false"`, { timeout: SHORT, label: "le bandeau replié" });
      const lateRefolded = await page.evaluate(BLOCK);
      must(/demain/i.test(lateRefolded.summary ?? ""), `replié après le dépliage de 20:02 : « ${lateRefolded.summary} » (Demain attendu)`);
      await setClock(page, null);
    });

    // 11. Compte A puis compte B.
    await point(11, "compte A puis compte B : rien de l'agenda de A", async () => {
      const SECRET = "Secret de A";
      const watch = `(() => {
        const leak = window.__agendaLeak = [];
        const check = (when) => { if (document.body.textContent.includes(${q(SECRET)})) leak.push(when); };
        check("au départ");
        new MutationObserver(() => check("modification du DOM")).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
        const tick = () => { check("image"); requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
        return true;
      })()`;
      const checkB = async (how) => {
        await new Promise((ok) => setTimeout(ok, 1500));
        const leak = await page.evaluate(`({ count: window.__agendaLeak.length, first: window.__agendaLeak[0] ?? null })`);
        must(leak.count === 0, `${how} : agenda de A visible ou présent dans la page (${leak.first})`);
        must(!(await page.evaluate(LOCAL_DB_TEXT)).includes(SECRET), `${how} : agenda de A encore dans la base locale`);
        must(!(await page.evaluate(BLOCK)).shown, `${how} : un bandeau d'agenda est affiché pour B (B n'a rien lié)`);
      };
      const events = [{ id: "s1", calendarId: "principal", day: 0, start: "11:00", end: "12:00", title: SECRET }];

      // En ligne.
      const a = await freshSession(ctx, "p11a", { linked: true, events });
      await learnLinkThroughSettings(page);
      await page.waitFor(`${BLOCK}.shown`, { timeout: SHORT, label: "le bandeau de A" });
      await page.tapSelector("#agenda-block .agenda-toggle");
      await page.waitFor(`${BLOCK}.titles.includes(${q(SECRET)})`, { timeout: SHORT, label: "l'événement de A affiché" });
      fake.seedUser({ email: "agenda-p11b@example.test", password: PASSWORD });
      await page.tapSelector("#menu-toggle");
      await page.waitFor(`!document.getElementById("menu-panel").hidden`, { label: "le menu" });
      await page.tapSelector("#sign-out");
      await page.waitFor(`!document.getElementById("auth").hidden`, { timeout: 15000, label: "l'écran de connexion" });
      await page.evaluate(watch);
      await signIn(page, "agenda-p11b@example.test");
      await toMain(page);
      await checkB("déconnexion en ligne");

      // Hors-ligne, A sans aucune tâche (la copie des tâches ne trahit pas A).
      fake.agenda.link(a.user.id);
      fake.agenda.setEvents(a.user.id, events);
      fake.seedUser({ email: "agenda-p11c@example.test", password: PASSWORD });
      await resetBrowser(page, appOrigin);
      await reload(page, appOrigin);
      await signIn(page, a.email);
      await toMain(page);
      await learnLinkThroughSettings(page);
      await page.tapSelector("#agenda-block .agenda-toggle");
      await page.waitFor(`${BLOCK}.titles.includes(${q(SECRET)})`, { timeout: SHORT, label: "l'événement de A affiché" });
      fake.setMode("down");
      await reload(page, appOrigin);
      await toMain(page);
      await page.tapSelector("#menu-toggle");
      await page.waitFor(`!document.getElementById("menu-panel").hidden`, { label: "le menu" });
      await page.tapSelector("#sign-out");
      await page.waitFor(`!document.getElementById("auth").hidden`, { timeout: 20000, label: "l'écran de connexion après la déconnexion hors-ligne" });
      fake.setMode("online");
      await page.evaluate(watch);
      await signIn(page, "agenda-p11c@example.test");
      await toMain(page);
      await checkB("déconnexion hors-ligne");
    });

    // 12. Délier.
    await point(12, "délier : un seul « unlink », bandeau et copie locale effacés", async () => {
      const { user } = await freshSession(ctx, "p12", { linked: true, events: EVENTS });
      await learnLinkThroughSettings(page);
      await waitBlock(page);
      await openSettings(page);
      await agendaSection(page);
      await page.waitFor(`!!document.getElementById("agenda-unlink")`, { timeout: SHORT, label: "« Délier » (#agenda-unlink)" });
      await page.tapSelector("#agenda-unlink");
      // Une confirmation éventuelle (#agenda-unlink-confirm) est acceptée.
      await new Promise((ok) => setTimeout(ok, 300));
      if (await page.evaluate(`!!document.getElementById("agenda-unlink-confirm")`)) await page.tapSelector("#agenda-unlink-confirm");
      await page.waitFor(`!!document.getElementById("agenda-link")`, { timeout: SHORT, label: "« Lier » après « Délier »" });
      must(fake.agenda.callsOf("unlink").length === 1, `${fake.agenda.callsOf("unlink").length} appel(s) « unlink » (1 attendu)`);
      must(fake.agenda.connection(user.id) === null, "le serveur garde le lien");
      await closeToMain(page);
      must(!(await page.evaluate(BLOCK)).shown, "bandeau encore affiché après « Délier »");
      const local = await page.evaluate(LOCAL_DB_TEXT);
      must(!local.includes("Dentiste") && !local.includes("Café"), "copie locale de l'agenda pas effacée");
      const callsBefore = fake.agenda.calls.length;
      await reload(page, appOrigin);
      await toMain(page);
      await new Promise((ok) => setTimeout(ok, 1000));
      must(fake.agenda.calls.length === callsBefore, "appel à la fonction après « Délier »");
    });

    // 13. Choix des agendas.
    await point(13, "choix des agendas : « N agendas choisis » sans noms, liste à l'ouverture ; sans redessin, confirmation ; échec : retour en arrière", async () => {
      const { user } = await freshSession(ctx, "p13", { linked: true, events: EVENTS });
      await openSettings(page);
      await agendaSection(page);
      // Réglages : le nombre seulement (status ne donne pas les noms), et la
      // liste des agendas n'est pas demandée tant que le choix n'est pas ouvert.
      await page.waitFor(`/\\b1\\b/.test(document.getElementById("agenda-calendars-count")?.textContent ?? "")`, { timeout: SHORT, label: "« 1 agenda choisi » (#agenda-calendars-count)" });
      await new Promise((ok) => setTimeout(ok, 500));
      must(fake.agenda.callsOf("calendars").length === 0, `${fake.agenda.callsOf("calendars").length} appel(s) « calendars » avant d'ouvrir le choix (0 attendu)`);
      must(!(await page.evaluate(`document.getElementById("agenda-settings")?.textContent ?? ""`)).includes("Sport"), "nom d'agenda affiché dans les Réglages avant d'ouvrir le choix");
      const opener = await page.evaluate(`(() => { const r = document.getElementById("agenda-calendars-open")?.getBoundingClientRect(); return r ? { w: r.width, h: r.height } : null; })()`);
      must(opener && opener.w >= MIN_TOUCH && opener.h >= MIN_TOUCH, `bouton du choix des agendas : ${opener ? `${Math.round(opener.w)} × ${Math.round(opener.h)} px` : "absent (#agenda-calendars-open)"}`);
      await page.tapSelector("#agenda-calendars-open");
      const sport = `#agenda-calendars input[data-calendar-id="sport"]`;
      await page.waitFor(`!!document.querySelector(${q(sport)})`, { timeout: SHORT, label: "la case de l'agenda « Sport »" });
      must(fake.agenda.callsOf("calendars").length === 1, `${fake.agenda.callsOf("calendars").length} appel(s) « calendars » pour ouvrir le choix (1 attendu)`);
      const statusCalls = fake.agenda.callsOf("status").length;
      const settingsReads = () => fake.entries.filter((e) => e.server === "api" && e.method === "GET" && e.target.includes("/rest/v1/user_settings")).length;
      const reads = settingsReads();
      await page.evaluate(`(document.getElementById("agenda-calendars").__benchMark = 1, true)`);
      const label = await page.evaluate(`(() => { const r = document.querySelector(${q(sport)}).closest("label").getBoundingClientRect(); return r.height; })()`);
      must(label >= MIN_TOUCH, `case « Sport » : zone tactile de ${label} px`);
      await page.tapSelector(sport);
      await page.waitFor(`document.getElementById("agenda-calendars-status")?.textContent === ${q(SAVED_SWITCH)}`, { timeout: SHORT, label: "la confirmation « Ce réglage est enregistré. »" });
      must(fake.agenda.callsOf("calendars").length === 2, `${fake.agenda.callsOf("calendars").length} appel(s) « calendars » (2 attendus : la liste, puis le choix)`);
      must(fake.agenda.connection(user.id)?.selected.includes("sport"), "choix non enregistré par le serveur");
      must(await page.evaluate(`document.getElementById("agenda-calendars")?.__benchMark === 1`), "la liste des agendas a été redessinée après l'enregistrement");
      must(fake.agenda.callsOf("status").length === statusCalls && settingsReads() === reads, "les Réglages ont été relus après l'enregistrement");

      fake.agenda.setMode("error");
      await page.tapSelector(sport);
      await page.waitFor(`!document.querySelector(${q(sport)}).disabled && document.querySelector(${q(sport)}).checked === true`, { timeout: SHORT, label: "la case revenue à son état après l'échec" });
      must(await page.evaluate(`(document.getElementById("agenda-calendars-status")?.textContent ?? "") === ""`), "confirmation affichée après un échec");
      must(fake.agenda.connection(user.id)?.selected.includes("sport"), "l'échec a modifié le choix enregistré");
    });

    // 14. Lecture refusée par la limite du serveur (429).
    await point(14, "lecture refusée (429) : la copie ou un message neutre, ni rouge ni rafale", async () => {
      const email = "agenda-p14@example.test";
      const user = fake.seedUser({ email, password: PASSWORD });
      fake.agenda.link(user.id);
      fake.agenda.setEvents(user.id, EVENTS);
      seedRoutineSkipped(fake, user.id);
      await resetBrowser(page, appOrigin);
      await reload(page, appOrigin);
      await signIn(page, email);
      await toMain(page);
      await learnLinkThroughSettings(page);
      await page.waitFor(`/2/.test(${BLOCK}.summary ?? "")`, { timeout: SHORT, label: "le bandeau rempli (2 événements)" });
      const quiet = `document.getElementById("app-error").textContent === ""`;

      // Avec une copie : elle reste affichée, datée, sans erreur.
      fake.agenda.setRateLimit("events", 3600);
      const readsBefore = fake.agenda.callsOf("events").length;
      await reload(page, appOrigin);
      await toMain(page);
      await page.waitFor(`/copie de \\d\\d:\\d\\d/.test(document.querySelector("#agenda-block .agenda-copy")?.textContent ?? "")`, { timeout: SHORT, label: "« copie de HH:MM » après un refus 429" });
      await new Promise((ok) => setTimeout(ok, 2500));
      const kept = await page.evaluate(BLOCK);
      must(kept.shown && /2/.test(kept.summary ?? ""), `refus 429 : la copie n'est plus affichée (« ${kept.summary} »)`);
      must(await page.evaluate(quiet), "refus 429 avec copie : erreur affichée");
      const withCopy = await page.evaluate(PALETTE_CHECK);
      must(withCopy.red.length === 0, `refus 429 avec copie : rouge dans le bandeau (${withCopy.red.join(" ; ")})`);
      const reads = fake.agenda.callsOf("events").length - readsBefore;
      must(reads >= 1, "refus 429 : la page n'a demandé aucune lecture (le cas n'a pas été joué)");
      must(reads === 1, `refus 429 : ${reads} lectures en 2,5 s (1 attendue : pas de nouvel essai en rafale)`);

      // Sans copie (autre appareil, dans la même minute) : un message neutre.
      await resetBrowser(page, appOrigin);
      await reload(page, appOrigin);
      await signIn(page, email);
      await toMain(page);
      await learnLinkThroughSettings(page);
      await waitBlock(page, "le bandeau sans copie, lecture refusée");
      await page.waitFor(`(() => { const n = document.querySelector("#agenda-block .agenda-note"); return !!n && n.textContent.trim().length > 0 && n.getBoundingClientRect().height > 0; })()`, { timeout: SHORT, label: "le message neutre sans copie (.agenda-note)" });
      await new Promise((ok) => setTimeout(ok, 1000));
      const empty = await page.evaluate(BLOCK);
      must(empty.rows === 0 && empty.titles.length === 0, `sans copie : ${empty.rows} événement(s) affiché(s)`);
      must(!/copie de/.test(empty.copy ?? ""), `sans copie : « ${empty.copy} » affiché`);
      must(empty.height >= MIN_TOUCH, `sans copie : ligne repliée de ${empty.height} px (au moins ${MIN_TOUCH})`);
      must(await page.evaluate(quiet), "refus 429 sans copie : erreur affichée");
      const noCopy = await page.evaluate(PALETTE_CHECK);
      must(noCopy.offCount === 0, `sans copie : couleurs hors des variables de :root (${noCopy.off.join(" ; ")})`);
      must(noCopy.red.length === 0, `sans copie : message en rouge (${noCopy.red.join(" ; ")})`);
    });

    // 15. « status » lent : les Réglages n'attendent pas la fonction.
    await point(15, "status lent (5 s) : Réglages sans attendre, ligne neutre puis mise à jour sur place, un seul « status »", async () => {
      await freshSession(ctx, "p15", { linked: true, events: EVENTS });
      fake.agenda.setDelay(STATUS_SLOW_MS);
      const statusBefore = fake.agenda.callsOf("status").length;
      await page.tapSelector("#menu-toggle");
      await page.waitFor(`!document.getElementById("menu-panel").hidden`, { label: "le menu" });
      const t0 = Date.now();
      await page.tapSelector("#nav-settings");
      await page.waitFor(`${isSettings} && !!document.getElementById("settings-form") && !!document.getElementById("agenda-settings")`, { timeout: STATUS_SLOW_MS + 3000, label: "les Réglages avec la section Agenda" });
      const shownMs = Date.now() - t0;
      must(shownMs < SETTINGS_MAX_MS, `Réglages affichés en ${shownMs} ms avec « status » à ${STATUS_SLOW_MS} ms (moins de ${SETTINGS_MAX_MS} attendu)`);
      const line = `(document.querySelector("#agenda-settings > div > p")?.textContent ?? "")`;
      const first = await page.evaluate(line);
      must(first === SETTINGS_TEXTS.unknown, `première ligne du bloc sans copie ni réponse : « ${first} » (ligne neutre attendue)`);
      await page.evaluate(`(document.getElementById("agenda-settings").__benchMark = 1, document.getElementById("settings-form").__benchMark = 1, true)`);
      // Toutes les lignes vues jusqu'à la réponse : jamais « pas lié ».
      const seen = new Set([first]);
      const end = Date.now() + STATUS_SLOW_MS + 3000;
      let current = first;
      while (Date.now() < end && current !== SETTINGS_TEXTS.active) {
        await new Promise((ok) => setTimeout(ok, 100));
        current = await page.evaluate(line);
        seen.add(current);
      }
      must(current === SETTINGS_TEXTS.active, `après la réponse de « status » : « ${current} » (« Lié… » attendu)`);
      must(!seen.has(SETTINGS_TEXTS.notLinked), "« Pas encore lié » affiché avant la réponse de « status »");
      must(await page.evaluate(`document.getElementById("agenda-settings")?.__benchMark === 1 && document.getElementById("settings-form")?.__benchMark === 1`), "les Réglages ont été redessinés au lieu d'une mise à jour sur place");
      await new Promise((ok) => setTimeout(ok, 1000));
      const statusCalls = fake.agenda.callsOf("status").length - statusBefore;
      must(statusCalls === 1, `${statusCalls} appel(s) « status » (1 attendu)`);
      log(`point 15 — mesures : Réglages affichés en ${shownMs} ms ; lignes vues : ${[...seen].map((s) => `« ${s.slice(0, 30)}… »`).join(" puis ")} ; ${statusCalls} « status »`);
    });
  } finally {
    await setClock(page, null).catch(() => {});
    await removeInstrument();
    await restorePush();
  }

  if (problems.length) {
    throw new Error(`${problems.length} point(s) sur 15 en échec :\n    ${problems.join("\n    ")}`);
  }
}
