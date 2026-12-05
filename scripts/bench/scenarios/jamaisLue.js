// Scénario « Copie jamais lue » : sans réseau et sans avoir jamais lu les tâches
// du serveur, l'app le dit au lieu d'affirmer que les listes sont vides. Une
// liste vraiment vide (lue sur le serveur) garde ses textes habituels.
// Chaque point repart d'un navigateur vidé et d'un compte neuf. Tous les points
// sont joués, puis le scénario échoue avec la liste de ceux qui ont échoué.
import { snapshotInPage, startRecording, STOP_RECORDING } from "../frames.js";

export const name = "Copie jamais lue : le dire au lieu de « rien »";

const PASSWORD = "mot-de-passe-du-banc"; // n'existe que dans le faux serveur
const MESSAGE = "Tes tâches s'afficheront dès que le réseau revient.";
const EMPTY_TEXTS = ["Rien de trié pour l'instant", "Aucune tâche archivée", "Aucune tâche pour l'instant"];
const EXPORT_MESSAGE = "Sauvegarde impossible pour l'instant : tes tâches ne sont pas encore chargées. Aucun fichier n'a été créé.";
const MARK_KEY = "mon-app-taches.tasksRead";
const WAIT_MS = 16000;

const snap = `(${snapshotInPage.toString()})()`;
const visible = (id) => `!document.getElementById(${JSON.stringify(id)}).hidden`;
const click = (id) => `document.getElementById(${JSON.stringify(id)}).click()`;
const CLOSE = `[...document.querySelectorAll("[data-close]")].find((b) => b.getClientRects().length > 0).click()`;
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const SHOWN_TEXT = `["app", "bilan"].map((id) => document.getElementById(id)).filter((el) => !el.hidden).map((el) => el.textContent).join("\\n")`;
const STATUS_SHOWN = `[...document.querySelectorAll('[role="status"]')].some((el) => el.getClientRects().length > 0 && el.textContent.trim() === ${JSON.stringify(MESSAGE)})`;

const day = (offset = 0) => {
  const d = new Date(Date.now() + offset * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

async function resetBrowser(page, appOrigin) {
  await page.goto(`${appOrigin}/__bench/probe.html`);
  await page.evaluate(`(async () => {
    localStorage.clear();
    sessionStorage.clear();
    for (const db of await indexedDB.databases()) {
      await new Promise((done) => {
        const req = indexedDB.deleteDatabase(db.name);
        req.onsuccess = req.onerror = req.onblocked = done;
      });
    }
    return true;
  })()`);
}

let accounts = 0;
function seedAccount(fake, tag, { empty = false } = {}) {
  accounts += 1;
  const email = `jamais-lue-${accounts}@example.test`;
  const user = fake.seedUser({ email, password: PASSWORD });
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 3 * 86400000).toISOString();
  const add = (text, extra = {}) => fake.db.tasks.push({
    id: crypto.randomUUID(), user_id: user.id, text, urgent: null, important: true, important_since: day(),
    done: false, completed_at: null, reminder_time: null, last_triaged_on: null, created_at: now, updated_at: now, ...extra,
  });
  if (!empty) {
    add(`${tag} ouverte 1`);
    add(`${tag} ouverte 2`);
    add(`${tag} archivée`, { done: true, completed_at: old, created_at: old });
  }
  fake.db.daily_routines.push({ user_id: user.id, local_date: day(), checks: { skipped: true }, created_at: now, updated_at: now });
  return { email, user };
}

async function signIn(page, email) {
  await page.waitFor(visible("auth"), { timeout: 20000, label: "l'écran de connexion" });
  await page.tapSelector("#auth-email");
  await page.typeText(email);
  await page.tapSelector("#auth-password");
  await page.typeText(PASSWORD);
  await page.tapSelector("#auth-signin");
}

async function toMain(page) {
  await page.waitFor(`(() => {
    const shown = (id) => !document.getElementById(id).hidden;
    if (shown("welcome")) { const b = document.getElementById("welcome-continue"); if (!b.disabled) b.click(); }
    if (shown("routine") && !document.getElementById("routine-skip").disabled) document.getElementById("routine-skip").click();
    if (shown("reprise")) document.querySelector("#reprise [data-exit]")?.click();
    return shown("app");
  })()`, { timeout: 30000, label: "l'écran principal" });
  await page.waitFor(`${snap}.complete.main`, { timeout: 20000, label: "« Aujourd'hui » complet" });
}

async function start({ page, fake, appOrigin }, tag, options) {
  fake.setMode("online");
  fake.setDelay(0);
  await page.setOffline(false);
  await resetBrowser(page, appOrigin);
  const account = seedAccount(fake, tag, options);
  await page.goto(`${appOrigin}/`);
  await signIn(page, account.email);
  await toMain(page);
  await pause(3300); // après les relevés différés du démarrage
  return account;
}

// Copie des tâches vidée ; `mark: true` : le repère « lue » disparaît aussi.
async function wipe(page, { mark = true } = {}) {
  await page.evaluate(`new Promise((done, fail) => {
    const open = indexedDB.open("mon-app-taches");
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("tasks_cache", "readwrite");
      tx.objectStore("tasks_cache").clear();
      tx.oncomplete = () => { db.close(); done(true); };
      tx.onabort = () => fail(tx.error);
    };
  })`);
  if (mark) await page.evaluate(`(localStorage.removeItem(${JSON.stringify(MARK_KEY)}), true)`);
}

const TRIPS = {
  history: { label: "Historique", menu: true, action: click("nav-history"), to: "history" },
  settings: { label: "Réglages", menu: true, action: click("nav-settings"), to: "settings" },
  bilan: { label: "Bilan", menu: true, action: click("nav-bilan"), to: "bilan" },
  close: { label: "Aujourd'hui", menu: false, action: CLOSE, to: "main" },
};

// Un trajet. `seen` : le message ou un texte « vide » apparus à un moment.
async function travel(page, trip) {
  if (trip.menu) {
    await page.tapSelector("#menu-toggle");
    await page.waitFor(visible("menu-panel"), { label: "le menu" });
  }
  await page.evaluate(`(() => {
    const seen = window.__seen = new Set();
    window.__observer?.disconnect();
    const look = () => {
      const text = ${SHOWN_TEXT};
      for (const t of ${JSON.stringify([MESSAGE, ...EMPTY_TEXTS])}) if (text.includes(t)) seen.add(t);
    };
    window.__observer = new MutationObserver(look);
    window.__observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    return true;
  })()`);
  await page.evaluate(startRecording(trip.action));
  await page.waitFor(`window.__frames.frames.some((f) => f.complete[${JSON.stringify(trip.to)}] && !f.loading && !f.menu)`,
    { timeout: WAIT_MS, label: `« ${trip.to} » complet` }).catch(() => {});
  const frames = await page.evaluate(STOP_RECORDING);
  await pause(200);
  return {
    loading: frames.some((f) => f.loading),
    text: await page.evaluate(SHOWN_TEXT),
    status: await page.evaluate(STATUS_SHOWN),
    seen: await page.evaluate(`(window.__observer.disconnect(), [...window.__seen])`),
  };
}

const brief = (r) => (r.status ? "message" : EMPTY_TEXTS.find((t) => r.text.includes(t)) ?? "autre");

function mustSayPending(must, log, label, r) {
  log(`    ${label} : ${brief(r)}`);
  must(r.status, `${label} : le message (role="status") est absent`);
  const wrong = r.seen.filter((t) => t !== MESSAGE);
  must(wrong.length === 0, `${label} : texte « vide » affiché (${wrong.join(", ")})`);
}

function mustStayUsual(must, log, label, r, expected) {
  log(`    ${label} : ${brief(r)}`);
  must(!r.seen.includes(MESSAGE), `${label} : le message est apparu`);
  if (expected) must(r.text.includes(expected), `${label} : « ${expected} » absent`);
}

// Historique, Aujourd'hui et Bilan, chacun jugé par `check(libellé, relevé)`.
async function tour(page, check, before = async () => {}) {
  await before();
  check("Historique", await travel(page, TRIPS.history));
  await before();
  check("Aujourd'hui", await travel(page, TRIPS.close));
  await before();
  check("Bilan", await travel(page, TRIPS.bilan));
}

// Fait échouer les seules lectures et écritures de tâches (connexion intacte),
// tant que sessionStorage.__sansTaches est posé.
const BLOCK_TASKS = `(() => {
  const send = window.fetch;
  window.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (sessionStorage.getItem("__sansTaches") && url.includes("/rest/v1/tasks")) return Promise.reject(new TypeError("Load failed"));
    return send(input, init);
  };
})();`;

const COUNT_TASK_READS = `(() => {
  window.__reads = 0;
  if (window.__counting) return true;
  window.__counting = true;
  const send = window.fetch;
  window.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method === "GET" && url.includes("/rest/v1/tasks")) window.__reads += 1;
    return send(input, init);
  };
  return true;
})()`;

const WATCH_DOWNLOADS = `(() => {
  window.__downloads = [];
  const original = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.download) { window.__downloads.push(this.download); return; }
    return original.call(this);
  };
  return true;
})()`;

async function exportTap(page) {
  await page.evaluate(WATCH_DOWNLOADS);
  await page.tapSelector("#menu-toggle");
  await page.waitFor(visible("menu-panel"), { label: "le menu" });
  await page.evaluate(click("export-json"));
  await pause(2500);
  return {
    downloads: await page.evaluate("window.__downloads.length"),
    // Le message propre à la sauvegarde, visible et annoncé (role="status").
    note: await page.evaluate(`[...document.querySelectorAll('[role="status"]')].filter((el) => el.getClientRects().length > 0 && el.textContent.trim() === ${JSON.stringify(EXPORT_MESSAGE)}).length`),
    listMessages: await page.evaluate(`document.getElementById("app").textContent.split(${JSON.stringify(MESSAGE)}).length - 1`),
    menuOpen: await page.evaluate(visible("menu-panel")),
  };
}

// Hors-ligne, jamais lue, Bilan ouvert sur le message.
async function pendingBilan(ctx, tag, must) {
  await start(ctx, tag);
  await wipe(ctx.page);
  await ctx.page.setOffline(true);
  const r = await travel(ctx.page, TRIPS.bilan);
  must(r.status, "préalable : le Bilan n'affiche pas le message");
}

const POINTS = [
  ["copie et repère effacés, hors-ligne : le message sur chaque écran", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "J1");
    await wipe(page);
    await page.setOffline(true);
    await tour(page, (label, r) => mustSayPending(must, log, label, r));
    must(await page.evaluate(`!document.querySelector("#bilan .bilan-tile")`), "Bilan : des tuiles à zéro restent affichées");
  }],

  ["copie seule effacée (le repère dit « avec tâches »), hors-ligne : le message", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "J2");
    await wipe(page, { mark: false });
    await page.setOffline(true);
    await tour(page, (label, r) => mustSayPending(must, log, label, r));
  }],

  ["zéro tâche lue sur le serveur, puis hors-ligne : les textes habituels", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "J3", { empty: true });
    await page.setOffline(true);
    const expected = { "Historique": EMPTY_TEXTS[1], "Aujourd'hui": EMPTY_TEXTS[0], "Bilan": EMPTY_TEXTS[2] };
    await tour(page, (label, r) => mustStayUsual(must, log, label, r, expected[label]));
  }],

  ["copie remplie mais sans repère (juste après la mise à jour), hors-ligne : jamais le message", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "J4");
    await page.evaluate(`(localStorage.removeItem(${JSON.stringify(MARK_KEY)}), true)`);
    await page.setOffline(true);
    const expected = { "Historique": "J4 archivée", "Aujourd'hui": "J4 ouverte 1" };
    await tour(page, (label, r) => mustStayUsual(must, log, label, r, expected[label]));
  }],

  ["copie et repère effacés, réseau lent (3,5 s) : « Chargement… » puis les vraies tâches", async (ctx, must, log) => {
    const { page, fake } = ctx;
    await start(ctx, "J5");
    const slow = async () => {
      // Réglages d'abord : on part toujours d'un écran déjà affiché.
      fake.setDelay(0);
      if (await page.evaluate(visible("bilan"))) await travel(page, TRIPS.close);
      await travel(page, TRIPS.settings);
      await wipe(page);
      fake.setDelay(3500);
    };
    const expected = { "Historique": "J5 archivée", "Aujourd'hui": "J5 ouverte 1", "Bilan": "terminée" };
    await tour(page, (label, r) => {
      mustStayUsual(must, log, label, r, expected[label]);
      must(r.loading, `${label} : pas de « Chargement… »`);
      must(!r.seen.some((t) => t !== MESSAGE), `${label} : un texte « vide » est passé (${r.seen.join(", ")})`);
    }, slow);
  }],

  ["compte B sans lecture possible : rien du repère de A", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const a = await start(ctx, "J6-A", { empty: true });
    const restore = await page.addInitScript(BLOCK_TASKS);
    try {
      await page.tapSelector("#menu-toggle");
      await page.evaluate(click("sign-out"));
      await page.waitFor(visible("auth"), { timeout: 30000, label: "la connexion après déconnexion" });
      must(await page.evaluate(`localStorage.getItem(${JSON.stringify(MARK_KEY)}) === null`), "le repère de A survit à la déconnexion");
      const b = seedAccount(fake, "J6-B");
      await page.goto(`${ctx.appOrigin}/`);
      await page.evaluate(`(sessionStorage.setItem("__sansTaches", "1"), true)`);
      await signIn(page, b.email);
      await toMain(page);
      // Un repère de A resté là (« lue, vide ») ne doit rien valoir pour B.
      await page.evaluate(`(localStorage.setItem(${JSON.stringify(MARK_KEY)}, ${JSON.stringify(JSON.stringify({ userId: a.user.id, hasRows: false }))}), true)`);
      mustSayPending(must, log, "Historique de B", await travel(page, TRIPS.history));
    } finally {
      await restore();
    }
  }],

  ["tâche ajoutée hors-ligne sur une copie jamais lue : elle s'affiche, avec le message", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "J7");
    await wipe(page);
    await page.setOffline(true);
    await travel(page, TRIPS.history);
    await travel(page, TRIPS.close);
    await page.evaluate(`(() => {
      document.getElementById("capture-input").value = "J7 provisoire";
      document.getElementById("capture-form").requestSubmit();
      return true;
    })()`);
    await page.waitFor(`document.getElementById("main-view").textContent.includes("J7 provisoire")`, { timeout: 15000, label: "la tâche ajoutée" });
    await pause(500);
    const text = await page.evaluate(SHOWN_TEXT);
    const status = await page.evaluate(STATUS_SHOWN);
    log(`    Aujourd'hui : tâche affichée, ${status ? "message" : "pas de message"}`);
    must(status, "le message est absent");
    must(!text.includes(EMPTY_TEXTS[0]), `« ${EMPTY_TEXTS[0]} » affiché`);
  }],

  ["export sur une copie jamais lue : aucun fichier, un message propre ; copie connue : un fichier", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "J8");
    await page.setOffline(true);
    const known = await exportTap(page);
    log(`    copie connue : ${known.downloads} fichier(s), ${known.note} message(s) de sauvegarde`);
    must(known.downloads === 1 && known.note === 0, "export normal modifié");
    await wipe(page);
    // « Aujourd'hui » redessiné sur la copie jamais lue, puis la sauvegarde.
    await travel(page, TRIPS.history);
    await travel(page, TRIPS.close);
    const unknown = await exportTap(page);
    log(`    jamais lue : ${unknown.downloads} fichier(s), ${unknown.note} message(s) de sauvegarde, ${unknown.listMessages} phrase(s) de liste`);
    must(unknown.downloads === 0, "un fichier a été créé");
    must(unknown.note === 1 && !unknown.menuOpen, "le message de sauvegarde n'est pas visible");
    must(unknown.listMessages === 1, "la phrase des listes n'est pas affichée une seule fois");
  }],

  ["retour du réseau sur l'Historique : les tâches remplacent le message", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "J9");
    await wipe(page);
    await page.setOffline(true);
    must((await travel(page, TRIPS.history)).status, "préalable : pas de message");
    await page.setOffline(false);
    await page.waitFor(`document.getElementById("main-view").textContent.includes("J9 archivée")`, { timeout: 15000, label: "les tâches après le retour" });
    log("    Historique : redessiné seul");
    must(!(await page.evaluate(STATUS_SHOWN)), "le message reste");
  }],

  ["retour du réseau sur le Bilan en attente : il se redessine seul", async (ctx, must, log) => {
    const { page } = ctx;
    await pendingBilan(ctx, "J10", must);
    await page.setOffline(false);
    // « terminée » : le titre d'un Bilan qui a de vraies tâches (pas « Aucune tâche »).
    await page.waitFor(`document.querySelector("#bilan .bilan-hero-title")?.textContent.includes("terminée")`, { timeout: 15000, label: "le Bilan redessiné avec les tâches" });
    log("    Bilan : redessiné seul");
    must(!(await page.evaluate(STATUS_SHOWN)), "le message reste");
  }],

  ["retour du réseau, message d'erreur en attente : pas de redessin du Bilan", async (ctx, must, log) => {
    const { page } = ctx;
    await pendingBilan(ctx, "J11", must);
    await page.evaluate(`(document.getElementById("app-error").textContent = "erreur du banc", true)`);
    await page.setOffline(false);
    await pause(5000);
    const status = await page.evaluate(STATUS_SHOWN);
    log(`    Bilan : ${status ? "inchangé" : "redessiné"}`);
    must(status, "le Bilan a été redessiné");
  }],

  ["réseau revenu mais inutilisable : une seule tentative, pas de boucle", async (ctx, must, log) => {
    const { page, fake } = ctx;
    await pendingBilan(ctx, "J12", must);
    await page.evaluate(COUNT_TASK_READS);
    fake.setMode("down");
    await page.setOffline(false);
    await pause(13000);
    const first = await page.evaluate("window.__reads");
    await pause(8000);
    const later = await page.evaluate("window.__reads");
    log(`    lectures demandées : ${first} après 13 s, ${later} après 21 s`);
    must(first >= 1, "aucune tentative");
    must(later === first, "les lectures continuent");
    must(await page.evaluate(STATUS_SHOWN), "le message a disparu");
  }],

  ["retour du réseau sur un Bilan normal : pas de redessin", async (ctx, must) => {
    const { page } = ctx;
    await start(ctx, "J13");
    await page.setOffline(true);
    await travel(page, TRIPS.bilan);
    await page.evaluate(`(document.querySelector("#bilan .bilan-hero").dataset.before = "1", true)`);
    await page.setOffline(false);
    await pause(5000);
    must(await page.evaluate(`!!document.querySelector("#bilan .bilan-hero[data-before]")`), "un Bilan normal a été redessiné");
  }],

  ["jeton expiré hors-ligne, puis retour : le Bilan se redessine après la reconnexion", async (ctx, must, log) => {
    const { page, fake, appOrigin } = ctx;
    await start(ctx, "J14");
    await page.goto(`${appOrigin}/__bench/probe.html`);
    await wipe(page);
    await page.evaluate(`(() => {
      const key = Object.keys(localStorage).find((k) => /^sb-.*-auth-token$/.test(k));
      const session = JSON.parse(localStorage.getItem(key));
      session.expires_at = Math.floor(Date.now() / 1000) - 3600;
      localStorage.setItem(key, JSON.stringify(session));
      return true;
    })()`);
    fake.setMode("down");
    await page.goto(`${appOrigin}/`);
    await page.waitFor(`!document.getElementById("offline-banner").hidden`, { timeout: 20000, label: "le bandeau hors-ligne" });
    await toMain(page);
    must((await travel(page, TRIPS.bilan)).status, "préalable : le Bilan n'affiche pas le message");
    fake.setMode("online");
    await page.setOffline(true);
    await page.setOffline(false);
    await page.waitFor(`document.querySelector("#bilan .bilan-hero-title")?.textContent.includes("terminée")`, { timeout: 30000, label: "le Bilan redessiné avec les tâches" });
    log("    Bilan : redessiné après la reconnexion");
  }],
];

export async function run(ctx) {
  const { page, fake, appOrigin, log } = ctx;
  const failures = [];
  const startWidth = await page.evaluate("window.innerWidth");
  // Comme horsLigne.js : sans service worker, Réglages attendrait navigator.serviceWorker.ready.
  const restorePush = await page.addInitScript("delete window.PushManager;");
  try {
    await page.resize(390, 844);
    for (const [index, [label, point]] of POINTS.entries()) {
      const problems = [];
      const must = (ok, detail) => { if (!ok) problems.push(detail); };
      try {
        await point(ctx, must, log);
      } catch (err) {
        problems.push(err.message);
      } finally {
        fake.setDelay(0);
        fake.setMode("online");
        await page.setOffline(false).catch(() => {});
      }
      log(`point ${index + 1}, ${label} : ${problems.length ? "ÉCHEC" : "ok"}`);
      for (const p of problems) log(`    ✗ ${p}`);
      if (problems.length) failures.push(`point ${index + 1} (${label})`);
    }
  } finally {
    await resetBrowser(page, appOrigin).catch(() => {});
    await restorePush();
    await page.resize(startWidth);
  }
  if (failures.length) throw new Error(`${failures.length} point(s) en échec : ${failures.join(" ; ")}`);
}
