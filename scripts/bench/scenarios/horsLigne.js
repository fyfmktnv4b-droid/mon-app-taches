// Scénario « Hors-ligne » : les lectures ne font pas attendre quand le réseau
// manque. Session VALIDE (porte serveur ouverte), trois pannes :
//   - mode avion (page.setOffline : navigator.onLine faux) ;
//   - réseau « en ligne » qui ne répond jamais (fake.setMode("hang")) ;
//   - réseau lent (fake.setDelay).
// Les durées sont relevées image par image (frames.js) :
//   « Chargement… » = de sa première image à l'écran d'arrivée complet ;
//   total           = du toucher à l'écran d'arrivée complet.
// Chaque point repart d'un navigateur vidé et d'un compte neuf (une requête
// restée sans réponse est ainsi coupée avant le point suivant). Tous les points
// sont joués, puis le scénario échoue avec la liste de ceux qui ont échoué.
import { snapshotInPage, startRecording, STOP_RECORDING } from "../frames.js";

export const name = "Hors-ligne : les lectures ne font pas attendre";

const PASSWORD = "mot-de-passe-du-banc"; // n'existe que dans le faux serveur
const OFFLINE_MAX_MS = 1000;           // mode avion : pas même « Chargement… » (300 ms)
const HANG_MIN_MS = 1800;              // sans réponse : on essaie d'abord le serveur…
const HANG_MAX_MS = 3500;              // … puis la copie, vers 2 s
const WAIT_MS = 16000;                 // au-delà, l'écran est considéré jamais arrivé

const snap = `(${snapshotInPage.toString()})()`;
const visible = (id) => `!document.getElementById(${JSON.stringify(id)}).hidden`;
const isComplete = (screen) => `${snap}.complete[${JSON.stringify(screen)}]`;
const click = (id) => `document.getElementById(${JSON.stringify(id)}).click()`;
const CLOSE = `[...document.querySelectorAll("[data-close]")].find((b) => b.getClientRects().length > 0).click()`;
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const SHOWN_TEXT = `["app", "bilan"].map((id) => document.getElementById(id)).filter((el) => !el.hidden).map((el) => el.innerText).join("\\n")`;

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

function seedTask(fake, userId, text, extra = {}) {
  const now = new Date().toISOString();
  fake.db.tasks.push({
    id: crypto.randomUUID(), user_id: userId, text, urgent: null, important: true, important_since: day(),
    done: false, completed_at: null, reminder_time: null, last_triaged_on: null, created_at: now, updated_at: now, ...extra,
  });
}

// Un compte neuf : deux tâches ouvertes, une archivée, routine déjà passée.
let accounts = 0;
function seedAccount(fake, tag) {
  accounts += 1;
  const email = `hors-ligne-${accounts}@example.test`;
  const user = fake.seedUser({ email, password: PASSWORD });
  seedTask(fake, user.id, `${tag} ouverte 1`);
  seedTask(fake, user.id, `${tag} ouverte 2`);
  const old = new Date(Date.now() - 3 * 86400000).toISOString();
  seedTask(fake, user.id, `${tag} archivée`, { done: true, completed_at: old, created_at: old });
  const now = new Date().toISOString();
  fake.db.daily_routines.push({ user_id: user.id, local_date: day(), checks: { skipped: true }, created_at: now, updated_at: now });
  return { email, user };
}

async function signIn(page, email) {
  await page.waitFor(visible("auth"), { timeout: 20000, label: "l'écran de connexion" });
  await page.evaluate(`(() => { document.getElementById("auth-email").value = ""; document.getElementById("auth-password").value = ""; return true; })()`);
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
  })()`, { timeout: 25000, label: "l'écran principal" });
  await page.waitFor(isComplete("main"), { timeout: 15000, label: "« Aujourd'hui » complet" });
}

// Navigateur vidé, compte neuf, « Aujourd'hui » affiché et copié en local.
async function start({ page, fake, appOrigin }, tag) {
  fake.setMode("online");
  fake.setDelay(0);
  await page.setOffline(false);
  await resetBrowser(page, appOrigin);
  const account = seedAccount(fake, tag);
  await page.goto(`${appOrigin}/`);
  await signIn(page, account.email);
  await toMain(page);
  await pause(3300); // après les relevés différés du démarrage (comme fermer.js)
  return account;
}

const TRIPS = {
  history: { label: "menu → Historique", menu: true, action: click("nav-history"), to: "history" },
  settings: { label: "menu → Réglages", menu: true, action: click("nav-settings"), to: "settings" },
  bilan: { label: "menu → Bilan", menu: true, action: click("nav-bilan"), to: "bilan" },
  close: { label: "« Fermer » → Aujourd'hui", menu: false, action: CLOSE, to: "main" },
  closeBilan: { label: "« Fermer » du Bilan → Aujourd'hui", menu: false, action: CLOSE, to: "main" },
};

// Un trajet, relevé image par image. Renvoie { total, loading, text }
// (total null : jamais arrivé ; loading 0 : aucun « Chargement… »).
async function travel(page, trip) {
  if (trip.menu) {
    await page.tapSelector("#menu-toggle");
    await page.waitFor(visible("menu-panel"), { label: "le menu" });
  }
  await page.evaluate(startRecording(trip.action));
  await page.waitFor(`window.__frames.frames.some((f) => f.complete[${JSON.stringify(trip.to)}] && !f.loading && !f.menu)`,
    { timeout: WAIT_MS, label: `« ${trip.to} » complet` }).catch(() => {});
  const frames = await page.evaluate(STOP_RECORDING);
  const arrived = frames.find((f) => f.complete[trip.to] && !f.loading && !f.menu);
  const waiting = frames.find((f) => f.loading);
  const end = arrived ? arrived.t : WAIT_MS;
  return { total: arrived ? arrived.t : null, loading: waiting ? end - waiting.t : 0, text: await page.evaluate(SHOWN_TEXT) };
}

const describe = (r) => `« Chargement… » ${r.loading} ms, total ${r.total === null ? `> ${WAIT_MS}` : r.total} ms`;

// Adresses de données demandées par la page (même hors-ligne, où elles
// n'atteignent jamais le faux serveur).
const WATCH_REQUESTS = `(() => {
  if (window.__asked) { window.__asked.length = 0; return true; }
  const asked = window.__asked = [];
  const send = window.fetch;
  window.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/rest/v1/")) asked.push((init?.method ?? "GET") + " " + url.split("/rest/v1/")[1].split("?")[0]);
    return send(input, init);
  };
  return true;
})()`;

const CACHED_TEXTS = `new Promise((done, fail) => {
  const open = indexedDB.open("mon-app-taches");
  open.onerror = () => fail(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const req = db.transaction("tasks_cache").objectStore("tasks_cache").getAll();
    req.onsuccess = () => { db.close(); done(req.result.map((t) => t.text).sort()); };
    req.onerror = () => fail(req.error);
  };
})`;

const CLEAR_CACHED_TASKS = `new Promise((done, fail) => {
  const open = indexedDB.open("mon-app-taches");
  open.onerror = () => fail(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const tx = db.transaction("tasks_cache", "readwrite");
    tx.objectStore("tasks_cache").clear();
    tx.oncomplete = () => { db.close(); done(true); };
    tx.onabort = () => fail(tx.error);
  };
})`;

// --- Écriture en route ------------------------------------------------------

const WRITE_DELAY_MS = 4000; // chaque requête attend 4 s : l'écriture est encore en route à la lecture
const SETTLE_MS = 17000;     // écritures et relectures sont terminées depuis longtemps

// Où la tâche `id` est dessinée sur « Aujourd'hui ».
const placeOf = (id) => `(() => {
  const row = document.querySelector('#main-view .task-row[data-id="${id}"]');
  if (!row) return "absente";
  if (row.classList.contains("task-done-row")) return "Terminé";
  if (row.classList.contains("task-unsorted")) return "À trier";
  const box = row.closest(".priority-card") ? "Important" : "Autres";
  return row.querySelector(".task-done").checked ? box + " (cochée)" : box + " (ouverte)";
})()`;

// Relève les endroits successifs de la tâche pendant `ms`, une fois « Aujourd'hui » affiché.
async function watchPlace(page, id, ms) {
  const places = [];
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const place = await page.evaluate(`(${snap}.complete.main ? ${placeOf(id)} : null)`);
    if (place && places.at(-1)?.place !== place) places.push({ place, t: Date.now() - t0 });
    await pause(100);
  }
  return places;
}

const story = (places) => places.map((p) => `${p.place} à ${p.t} ms`).join(", puis ") || "jamais affiché";

// Une tâche Important créée il y a `daysAgo` jours : « À reprendre » la propose au démarrage.
async function openReprise({ page, fake, appOrigin }, tag, daysAgo) {
  fake.setMode("online");
  fake.setDelay(0);
  await page.setOffline(false);
  await resetBrowser(page, appOrigin);
  const { email, user } = seedAccount(fake, tag);
  const created = new Date(Date.now() - daysAgo * 86400000).toISOString();
  seedTask(fake, user.id, `${tag} en attente`, { created_at: created, important_since: day(-daysAgo) });
  const task = fake.db.tasks.at(-1);
  await page.goto(`${appOrigin}/`);
  await signIn(page, email);
  await page.waitFor(`${visible("welcome")} && !document.getElementById("welcome-continue").disabled`, { timeout: 25000, label: "l'accueil" });
  await page.tapSelector("#welcome-continue");
  await page.waitFor(`(() => {
    if (${visible("routine")} && !document.getElementById("routine-skip").disabled) document.getElementById("routine-skip").click();
    return ${visible("reprise")} && !!document.querySelector('#reprise [data-id="${task.id}"]');
  })()`, { timeout: 25000, label: "l'écran « À reprendre » avec la tâche" });
  await pause(3300);
  return task;
}

// Traite la tâche sur « À reprendre » (`action`), sort aussitôt, puis relève où
// elle apparaît sur « Aujourd'hui ».
async function repriseExit({ page, fake }, task, action) {
  fake.setDelay(WRITE_DELAY_MS);
  await page.evaluate(`(() => {
    document.querySelector('#reprise [data-id="${task.id}"] [data-action="${action}"]').click();
    document.querySelector("#reprise [data-exit]").click();
    return true;
  })()`);
  return watchPlace(page, task.id, SETTLE_MS);
}

const POINTS = [
  ["mode avion : chaque écran arrive tout de suite, d'après la copie", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "A1");
    await page.setOffline(true);
    await page.evaluate(WATCH_REQUESTS);
    for (const [trip, expected] of [["history", "A1 archivée"], ["close", "A1 ouverte 1"], ["settings", "Réglages indisponibles hors-ligne"],
      ["close", "A1 ouverte 1"], ["bilan", "Bilan de la semaine"], ["closeBilan", "A1 ouverte 1"]]) {
      const r = await travel(page, TRIPS[trip]);
      log(`    mode avion | ${TRIPS[trip].label} : ${describe(r)}`);
      must(r.total !== null && r.total < OFFLINE_MAX_MS && r.loading === 0, `${TRIPS[trip].label} : ${describe(r)}`);
      must(r.text.includes(expected), `${TRIPS[trip].label} : « ${expected} » absent de l'écran`);
    }
    const reads = (await page.evaluate("window.__asked")).filter((a) => a.startsWith("GET tasks") || a.startsWith("GET daily_routines"));
    must(reads.length === 0, `lectures demandées au serveur en mode avion : ${reads.join(", ")}`);
  }],

  ["réseau lent (150 ms) : les données du serveur arrivent, sans repli", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx, "A2");
    seedTask(fake, user.id, "A2 ajoutée ailleurs");
    fake.setDelay(150);
    await travel(page, TRIPS.history);
    const r = await travel(page, TRIPS.close);
    log(`    150 ms | ${TRIPS.close.label} : ${describe(r)}`);
    must(r.text.includes("A2 ajoutée ailleurs"), "la tâche ajoutée sur le serveur n'apparaît pas");
  }],

  ["jamais de réponse (en ligne) : la copie vers 2 s", async (ctx, must, log) => {
    const { page, fake } = ctx;
    await start(ctx, "A3");
    fake.setMode("hang");
    for (const [trip, expected] of [["history", "A3 archivée"], ["close", "A3 ouverte 1"], ["bilan", "Bilan de la semaine"], ["closeBilan", "A3 ouverte 1"]]) {
      const r = await travel(page, TRIPS[trip]);
      log(`    sans réponse | ${TRIPS[trip].label} : ${describe(r)}`);
      must(r.total !== null && r.total >= HANG_MIN_MS && r.total <= HANG_MAX_MS, `${TRIPS[trip].label} : ${describe(r)}`);
      must(r.text.includes(expected), `${TRIPS[trip].label} : « ${expected} » absent de l'écran`);
      if (r.total === null) break; // écran jamais arrivé : les trajets suivants n'ont plus de départ
    }
  }],

  ["réponse tardive après le repli : ni l'écran ni la copie ne changent", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx, "A4");
    const before = await page.evaluate(CACHED_TEXTS);
    seedTask(fake, user.id, "A4 tardive archivée", { done: true, completed_at: new Date(Date.now() - 3 * 86400000).toISOString() });
    fake.setDelay(3500);
    const r = await travel(page, TRIPS.history);
    log(`    réponse à 3500 ms | ${TRIPS.history.label} : ${describe(r)}`);
    must(r.total !== null && r.total <= HANG_MAX_MS, `repli trop tard : ${describe(r)}`);
    await pause(5000); // la réponse tardive a eu largement le temps d'arriver
    must(!(await page.evaluate(SHOWN_TEXT)).includes("A4 tardive"), "la réponse tardive a changé l'écran");
    must(JSON.stringify(await page.evaluate(CACHED_TEXTS)) === JSON.stringify(before), "la réponse tardive a changé la copie locale");
  }],

  ["écriture puis relecture lente : ce qui vient d'être fait ne disparaît pas", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx, "A5");
    fake.setDelay(2500);
    await page.evaluate(`(() => {
      document.getElementById("capture-input").value = "A5 créée";
      document.getElementById("capture-form").requestSubmit();
      return true;
    })()`);
    await page.waitFor(`document.getElementById("main-view").textContent.includes("A5 créée")`, { timeout: 20000, label: "la tâche créée à l'écran" })
      .catch(() => must(false, "la tâche créée n'apparaît pas après une relecture lente"));
    await pause(1000);
    must(fake.db.tasks.filter((t) => t.user_id === user.id && t.text === "A5 créée").length === 1, "la tâche créée n'est pas exactement une fois sur le serveur");

    // Cocher puis « Validé ? » : après le redessin, la tâche reste terminée.
    const target = fake.db.tasks.find((t) => t.user_id === user.id && t.text === "A5 ouverte 1");
    const row = `#main-view .task-row[data-id="${target.id}"]`;
    await page.evaluate(`(() => {
      document.querySelector('${row} .task-done').click();
      document.querySelector('${row} .validate-btn').click();
      return true;
    })()`);
    await page.waitFor(`!!document.querySelector('#main-view .task-done-row[data-id="${target.id}"]')`, { timeout: 20000, label: "la tâche dans « Terminé »" })
      .catch(() => must(false, "la tâche cochée ne passe pas dans « Terminé » après une relecture lente"));
    await pause(1000);
    must(await page.evaluate(`!!document.querySelector('#main-view .task-done-row[data-id="${target.id}"]')`), "la tâche cochée est redevenue ouverte");
    log("    écriture puis relecture à 2500 ms : tâche créée puis tâche cochée contrôlées");
  }],

  ["retour du réseau : la file part une fois, sans doublon", async (ctx, must) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx, "A6");
    await page.setOffline(true);
    await page.evaluate(`(() => {
      document.getElementById("capture-input").value = "A6 hors-ligne";
      document.getElementById("capture-form").requestSubmit();
      return true;
    })()`);
    await page.waitFor(`document.getElementById("main-view").textContent.includes("A6 hors-ligne")`, { timeout: 20000, label: "la tâche créée hors-ligne" });
    await travel(page, TRIPS.history);
    await page.setOffline(false);
    const end = Date.now() + 15000;
    const mine = () => fake.db.tasks.filter((t) => t.user_id === user.id && t.text === "A6 hors-ligne");
    while (mine().length === 0 && Date.now() < end) await pause(100);
    await pause(2000);
    await travel(page, TRIPS.close);
    must(mine().length === 1, `sur le serveur : ${mine().length} fois`);
    must((await page.evaluate(CACHED_TEXTS)).filter((t) => t === "A6 hors-ligne").length === 1, "la copie locale n'a pas la tâche exactement une fois");
    // textContent : la tâche, non classée, est dans la liste « À trier » repliée.
    const shown = await page.evaluate(`document.getElementById("main-view").textContent`);
    must(shown.split("A6 hors-ligne").length === 2, "l'écran n'affiche pas la tâche exactement une fois");
  }],

  ["sans copie locale ET hors-ligne : « les tâches s'afficheront », pas « rien », sans l'attente", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx, "A7");
    await page.evaluate(CLEAR_CACHED_TASKS);
    await page.setOffline(true);
    // Les tâches existent sur le serveur, l'app ne les a plus : elle le dit.
    const expected = "Tes tâches s'afficheront dès que le réseau revient.";
    for (const trip of ["history", "close"]) {
      const r = await travel(page, TRIPS[trip]);
      log(`    sans copie, mode avion | ${TRIPS[trip].label} : ${describe(r)}, « ${expected} » ${r.text.includes(expected) ? "affiché" : "ABSENT"}`);
      must(r.text.includes(expected), `${TRIPS[trip].label} : « ${expected} » absent`);
      must(r.total !== null && r.total < OFFLINE_MAX_MS, `${TRIPS[trip].label} : ${describe(r)}`);
    }
    const bilan = await travel(page, TRIPS.bilan);
    log(`    sans copie, mode avion | ${TRIPS.bilan.label} : ${describe(bilan)}, affiche « ${bilan.text.replace(/\s+/g, " ").slice(0, 220)} »`);
    must(bilan.text.includes(expected), `${TRIPS.bilan.label} : « ${expected} » absent`);
    must(bilan.total !== null && bilan.total < OFFLINE_MAX_MS, `${TRIPS.bilan.label} : ${describe(bilan)}`);
  }],

  ["sans copie locale, réseau lent (3,5 s) : on attend le serveur", async (ctx, must, log) => {
    const { page, fake } = ctx;
    await start(ctx, "A8");
    await page.evaluate(CLEAR_CACHED_TASKS);
    fake.setDelay(3500);
    const r = await travel(page, TRIPS.history);
    log(`    sans copie, 3500 ms | ${TRIPS.history.label} : ${describe(r)}`);
    must(r.text.includes("A8 archivée"), "les tâches du serveur n'apparaissent pas");
  }],

  ["compte A puis B, serveur muet pendant les lectures de A : rien de A chez B", async (ctx, must) => {
    const { page, fake } = ctx;
    await start(ctx, "SECRET-A");
    fake.setMode("hang");
    await travel(page, TRIPS.history);
    // Serveur muet : la déconnexion se termine sur l'appareil après 8 s (rechargement).
    await page.tapSelector("#menu-toggle");
    await page.evaluate(click("sign-out"));
    await page.waitFor(visible("auth"), { timeout: 30000, label: "la connexion après déconnexion" });
    await pause(1500);
    fake.setMode("online");
    const b = seedAccount(fake, "B9");
    await signIn(page, b.email);
    await toMain(page);
    must(!(await page.evaluate("document.body.textContent")).includes("SECRET-A"), "une tâche du compte A est dans la page de B");
    must(!(await page.evaluate(CACHED_TEXTS)).some((t) => t.includes("SECRET-A")), "une tâche du compte A est dans la copie locale de B");
  }],

  ["ouverture en mode avion, jeton expiré : bandeau « Mode hors-ligne » et copie", async (ctx, must, log) => {
    const { page, fake, appOrigin } = ctx;
    await start(ctx, "A10");
    // Jeton expiré dans la session gardée par le SDK.
    await page.goto(`${appOrigin}/__bench/probe.html`);
    await page.evaluate(`(() => {
      const key = Object.keys(localStorage).find((k) => /^sb-.*-auth-token$/.test(k));
      const session = JSON.parse(localStorage.getItem(key));
      session.expires_at = Math.floor(Date.now() / 1000) - 3600;
      localStorage.setItem(key, JSON.stringify(session));
      return true;
    })()`);
    // Mode avion à l'ouverture : les fichiers de l'app se chargent (le banc n'a
    // pas de service worker), navigator.onLine est faux et Supabase est coupé.
    fake.setMode("down");
    const restore = await page.addInitScript(`Object.defineProperty(Navigator.prototype, "onLine", { get: () => false, configurable: true });`);
    try {
      const t0 = Date.now();
      await page.goto(`${appOrigin}/`);
      await page.waitFor(`!document.getElementById("offline-banner").hidden`, { timeout: 15000, label: "le bandeau hors-ligne" });
      log(`    jeton expiré, mode avion : bandeau après ${Date.now() - t0} ms`);
      must((await page.evaluate(`document.getElementById("offline-banner").textContent`)).includes("Mode hors-ligne"), "le bandeau n'annonce pas le mode hors-ligne");
      await toMain(page);
      must(await page.evaluate(`!document.getElementById("offline-banner").hidden`), "bandeau absent sur « Aujourd'hui »");
      must((await page.evaluate(SHOWN_TEXT)).includes("A10 ouverte 1"), "la copie locale n'est pas affichée");
    } finally {
      await restore();
    }
  }],

  ["écriture en route, écran principal : la tâche validée ne redevient pas ouverte", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx, "A11");
    const target = fake.db.tasks.find((t) => t.user_id === user.id && t.text === "A11 ouverte 1");
    const row = `#main-view .task-row[data-id="${target.id}"]`;
    fake.setDelay(WRITE_DELAY_MS);
    await page.evaluate(`(() => {
      document.querySelector('${row} .task-done').click();
      document.querySelector('${row} .validate-btn').click();
      setTimeout(() => document.dispatchEvent(new Event("visibilitychange")), 100); // retour au premier plan
      return true;
    })()`);
    const places = await watchPlace(page, target.id, 13000);
    log(`    « Validé ? » puis retour au premier plan : ${story(places)}`);
    must(!places.some((p) => p.place.endsWith("(ouverte)")), `la tâche est redevenue ouverte : ${story(places)}`);
    must(places.at(-1)?.place === "Terminé", `à la fin : ${places.at(-1)?.place}`);
  }],

  ["« À reprendre », « Récupérer » puis sortie : la tâche passe dans « À trier »", async (ctx, must, log) => {
    const task = await openReprise(ctx, "A12", 10);
    const places = await repriseExit(ctx, task, "recover");
    log(`    « Récupérer » (semaine passée), sur « Aujourd'hui » : ${story(places)}`);
    must(!places.some((p) => p.place.startsWith("Important")), `encore montrée dans Important : ${story(places)}`);
    must(places.at(-1)?.place === "À trier", `à la fin : ${places.at(-1)?.place}`);
  }],

  ["« À reprendre », « Valider » puis sortie : la tâche ne reste pas ouverte", async (ctx, must, log) => {
    const task = await openReprise(ctx, "A13", 2);
    const places = await repriseExit(ctx, task, "validate");
    log(`    « Valider », sur « Aujourd'hui » : ${story(places)}`);
    // Validée à la date d'hier : une fois à jour, elle n'est plus sur « Aujourd'hui ».
    must(places.at(-1)?.place === "absente", `à la fin : ${places.at(-1)?.place}`);
  }],
  ["message d'erreur affiché à la fin des écritures : pas de redessin, il reste", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const task = await openReprise(ctx, "A14", 2);
    const delay = 6000; // « Aujourd'hui » arrive vers 9 s, les écritures finissent vers 12 s
    fake.setDelay(delay);
    await page.evaluate(`(() => {
      document.querySelector('#reprise [data-id="${task.id}"] [data-action="validate"]').click();
      document.querySelector("#reprise [data-exit]").click();
      return true;
    })()`);
    await page.waitFor(`${snap}.complete.main && !!document.querySelector('#main-view .task-row[data-id="${task.id}"]')`,
      { timeout: 20000, label: "« Aujourd'hui » avec la tâche, avant la fin des écritures" });
    must(task.done === false, "préalable : les écritures étaient déjà finies, le point ne prouve rien");
    // Erreur de l'app elle-même (tâche trop longue : refusée sans rien envoyer), sans focus dans le champ.
    await page.evaluate(`(() => {
      const input = document.getElementById("capture-input");
      input.value = "x".repeat(1001);
      document.getElementById("capture-form").requestSubmit();
      input.value = "";
      document.querySelector('#main-view .task-row[data-id="${task.id}"]').dataset.before = "1";
      return true;
    })()`);
    must(await page.evaluate(`document.getElementById("app-error").textContent !== ""`), "préalable : aucun message d'erreur affiché");
    const end = Date.now() + 20000;
    while (task.done !== true && Date.now() < end) await pause(100);
    must(task.done === true, "préalable : les écritures n'ont pas fini");
    await pause(delay + 3000); // un redessin aurait eu le temps de relire et de dessiner
    const after = await page.evaluate(`({
      error: document.getElementById("app-error").textContent,
      sameRow: !!document.querySelector('#main-view .task-row[data-id="${task.id}"][data-before]'),
    })`);
    log(`    erreur affichée : ${after.sameRow ? "aucun redessin" : "écran redessiné"}, message ${after.error ? "toujours là" : "effacé"}`);
    must(after.sameRow, "l'écran a été redessiné");
    must(after.error !== "", "le message d'erreur a été effacé");
  }],
];

export async function run(ctx) {
  const { page, fake, appOrigin, log } = ctx;
  const failures = [];
  const startWidth = await page.evaluate("window.innerWidth");
  // Comme enUnCoup.js : sans service worker, Réglages attendrait navigator.serviceWorker.ready.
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
