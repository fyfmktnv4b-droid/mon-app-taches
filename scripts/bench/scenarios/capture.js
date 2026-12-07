// Scénario « Capture » : la saisie d'une tâche, surtout sans réseau.
//   - hors-ligne (navigator.onLine faux), la tâche apparaît et le champ se vide
//     tout de suite, sans attendre le SDK ;
//   - un second envoi pendant une capture ne crée pas de doublon, et le texte
//     écrit entre-temps n'est pas perdu ;
//   - deux tâches identiques envoyées l'une après l'autre restent possibles.
// Chaque point repart d'un navigateur vidé et d'un compte neuf. Tous les points
// sont joués, puis le scénario échoue avec la liste de ceux qui ont échoué.

export const name = "Capture : hors-ligne tout de suite, sans doublon";

const PASSWORD = "mot-de-passe-du-banc"; // n'existe que dans le faux serveur
const SHOWN_MAX_MS = 500;   // hors-ligne : tâche affichée et champ vidé
const WAIT_MS = 40000;      // au-delà, la capture est considérée jamais finie
const SLOW_USER_MS = 3500;  // lenteur injectée sur la vérification du compte
const SLOW_NET_MS = 3000;   // réseau lent : chaque réponse du faux serveur
const AGAIN_MS = 1000;      // second appui sur « + », le premier encore en cours
const MARKER_KEY = "mon-app-taches.lastUser";

const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const visible = (id) => `!document.getElementById(${JSON.stringify(id)}).hidden`;

const today = () => {
  const d = new Date();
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
function seedAccount(fake) {
  accounts += 1;
  const email = `capture-${accounts}@example.test`;
  const user = fake.seedUser({ email, password: PASSWORD });
  const now = new Date().toISOString();
  fake.db.daily_routines.push({ user_id: user.id, local_date: today(), checks: { skipped: true }, created_at: now, updated_at: now });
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
}

// Navigateur vidé, compte neuf, « Aujourd'hui » affiché, session valide.
async function start({ page, fake, appOrigin }) {
  fake.setMode("online");
  fake.setDelay(0);
  await page.setOffline(false);
  await resetBrowser(page, appOrigin);
  const account = seedAccount(fake);
  await page.goto(`${appOrigin}/`);
  await signIn(page, account.email);
  await toMain(page);
  await pause(3300); // après les relevés différés du démarrage (comme fermer.js)
  return account;
}

// Types des modifications en attente dans la file.
const QUEUE = `new Promise((done, fail) => {
  const open = indexedDB.open("mon-app-taches");
  open.onerror = () => fail(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const req = db.transaction("pending_mutations").objectStore("pending_mutations").getAll();
    req.onsuccess = () => { db.close(); done(req.result.map((m) => m.type)); };
    req.onerror = () => fail(req.error);
  };
})`;

// La vérification du compte (/auth/v1/user) répond ou échoue avec retard.
const SLOW_USER = `(() => {
  const send = window.fetch;
  window.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/auth/v1/user")) await new Promise((ok) => setTimeout(ok, ${SLOW_USER_MS}));
    return send(input, init);
  };
  return true;
})()`;

// Jeton expiré dans la session gardée par le SDK, l'app restant ouverte.
const EXPIRE_TOKEN = `(() => {
  const key = Object.keys(localStorage).find((k) => /^sb-.*-auth-token$/.test(k));
  const session = JSON.parse(localStorage.getItem(key));
  session.expires_at = Math.floor(Date.now() / 1000) - 3600;
  localStorage.setItem(key, JSON.stringify(session));
  return true;
})()`;

// Le repère local désigne un autre compte que celui de la session.
const pointMarkerAt = (userId) => `(() => {
  const marker = JSON.parse(localStorage.getItem("${MARKER_KEY}"));
  localStorage.setItem("${MARKER_KEY}", JSON.stringify({ ...marker, userId: ${JSON.stringify(userId)} }));
  return true;
})()`;

// Envoie `text` par « + » et note quand le champ se vide et quand la tâche
// apparaît. `twice` : second envoi immédiat. `later` : { ms, value } = ms après,
// le champ reçoit `value` (null : inchangé) et « + » est touché de nouveau.
const send = (text, { twice = false, later = null } = {}) => `(() => {
  const input = document.getElementById("capture-input");
  const button = document.getElementById("capture-submit");
  const t0 = performance.now();
  const seen = window.__capture = { cleared: null, shown: null, again: ${later ? "false" : "true"} };
  const timer = setInterval(() => {
    const t = Math.round(performance.now() - t0);
    if (seen.cleared === null && input.value === "") seen.cleared = t;
    if (seen.shown === null && document.getElementById("main-view").textContent.includes(${JSON.stringify(text)})) seen.shown = t;
    if (seen.cleared !== null && seen.shown !== null) clearInterval(timer);
  }, 20);
  input.value = ${JSON.stringify(text)};
  button.click();
  ${twice ? "button.click();" : ""}
  ${later ? `setTimeout(() => {
    ${later.value === null ? "" : `input.value = ${JSON.stringify(later.value)};`}
    button.click();
    seen.again = true;
  }, ${later.ms});` : ""}
  return true;
})()`;

// Attend la fin de la capture (tâche à l'écran, second appui fait).
async function captured(page) {
  await page.waitFor(`window.__capture.shown !== null && window.__capture.again`, { timeout: WAIT_MS, label: "la tâche à l'écran" })
    .catch(() => {});
  await pause(500);
  return page.evaluate("window.__capture");
}

const describe = (m) => `affichée en ${m.shown ?? `> ${WAIT_MS}`} ms, champ vidé en ${m.cleared ?? `> ${WAIT_MS}`} ms`;
const quick = (m) => m.shown !== null && m.shown < SHOWN_MAX_MS && m.cleared !== null && m.cleared < SHOWN_MAX_MS;

const rows = (fake, text, userId) => fake.db.tasks.filter((t) => t.text === text && (!userId || t.user_id === userId));

// Retour du réseau : attend que la file soit vide (ou 20 s), puis rend son contenu.
async function backOnline({ page, fake }) {
  fake.setDelay(0);
  fake.setMode("online");
  await page.setOffline(false);
  const end = Date.now() + 20000;
  while ((await page.evaluate(QUEUE)).length > 0 && Date.now() < end) await pause(200);
  await pause(1000);
  return page.evaluate(QUEUE);
}

// --- Mention pendant la capture ---------------------------------------------

const STATUS_TEXT = "Ajout en cours…";
const STATUS_NET_MS = 1500; // chaque réponse : la capture dure environ 3 s

// Champ vide et aucun message : l'état de repos avant une mesure. L'événement
// « input » donne au champ la hauteur qu'il a dès qu'on y a tapé (52 px, contre
// 54 px à l'ouverture), sinon la première capture paraîtrait déplacer la liste.
const IDLE = `(() => {
  const input = document.getElementById("capture-input");
  input.value = "";
  input.dispatchEvent(new Event("input"));
  document.getElementById("app-error").textContent = "";
  return true;
})()`;

// null si la mention n'existe pas. `readable` : à l'écran, entière, et sans
// recouvrir le champ ni « + ».
const STATUS = `(() => {
  const el = document.getElementById("capture-status");
  if (!el) return null;
  const style = getComputedStyle(el);
  const box = el.getBoundingClientRect();
  const apart = (id) => {
    const other = document.getElementById(id).getBoundingClientRect();
    return box.right <= other.left || box.left >= other.right || box.bottom <= other.top || box.top >= other.bottom;
  };
  const rendered = style.display !== "none" && style.visibility !== "hidden";
  return {
    role: el.getAttribute("role"),
    text: el.textContent.trim(),
    rendered,
    readable: rendered && Number(style.opacity) > 0 && box.width > 1 && box.height > 1
      && el.scrollWidth <= el.clientWidth + 1
      && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
      && apart("capture-input") && apart("capture-submit"),
  };
})()`;

// Positions à l'écran : le cadre (liste et barre de saisie) et le contenu de la liste.
const LAYOUT = `(() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(" "); };
  const byId = (id) => box(document.getElementById(id));
  const frame = Object.fromEntries(["main-view", "capture-form", "capture-input", "capture-submit"].map((id) => [id, byId(id)]));
  const content = Object.fromEntries([...document.getElementById("main-view").children].map((el, i) => ["liste " + (i + 1), box(el)]));
  return { ...frame, ...content, frame };
})()`;

// Noms des éléments qui ne sont plus à la même place.
const shifts = (from, to) => Object.keys(from).filter((key) => key !== "frame" && from[key] !== to[key]);

// Quand window.__breakCapture est vrai : le serveur refuse la tâche après un
// délai, puis la file refuse de la garder.
const BREAKABLE = `(() => {
  const send = window.fetch;
  window.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (window.__breakCapture && init?.method === "POST" && url.includes("/rest/v1/tasks")) {
      await new Promise((ok) => setTimeout(ok, ${STATUS_NET_MS}));
      throw new TypeError("panne du banc");
    }
    return send(input, init);
  };
  const add = IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add = function (...args) {
    if (window.__breakCapture && this.name === "pending_mutations") throw new Error("file pleine (banc)");
    return add.apply(this, args);
  };
  return true;
})()`;

const POINTS = [
  ["hors-ligne, un envoi : une seule tâche", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx);
    await page.setOffline(true);
    await page.evaluate(send("C1"));
    log(`    ${describe(await captured(page))}`);
    const queued = await page.evaluate(QUEUE);
    const left = await backOnline(ctx);
    log(`    en file : ${queued.length}, sur le serveur : ${rows(fake, "C1", user.id).length}`);
    must(queued.length === 1, `en file : ${queued.length}`);
    must(rows(fake, "C1", user.id).length === 1, `sur le serveur : ${rows(fake, "C1", user.id).length} fois`);
    must(left.length === 0, `restées en file : ${left.length}`);
  }],

  ["hors-ligne, vérification du compte lente : la saisie ne l'attend pas", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx);
    await page.evaluate(SLOW_USER);
    await page.setOffline(true);
    await page.evaluate(send("C2"));
    const m = await captured(page);
    log(`    ${describe(m)}`);
    must(quick(m), describe(m));
  }],

  ["hors-ligne, jeton expiré pendant l'usage : la saisie ne l'attend pas", async (ctx, must, log) => {
    const { page } = ctx;
    await start(ctx);
    await page.evaluate(EXPIRE_TOKEN);
    await page.setOffline(true);
    await page.evaluate(send("C3"));
    const m = await captured(page);
    log(`    ${describe(m)}`);
    must(quick(m), describe(m));
    const queued = await page.evaluate(QUEUE);
    must(queued.length === 1, `en file : ${queued.length}`);
  }],

  ["hors-ligne, deux envois immédiats : une seule tâche", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx);
    await page.setOffline(true);
    await page.evaluate(send("C4", { twice: true }));
    await captured(page);
    const queued = await page.evaluate(QUEUE);
    await backOnline(ctx);
    log(`    en file : ${queued.length}, sur le serveur : ${rows(fake, "C4", user.id).length}`);
    must(queued.length === 1, `en file : ${queued.length}`);
    must(rows(fake, "C4", user.id).length === 1, `sur le serveur : ${rows(fake, "C4", user.id).length} fois`);
  }],

  ["créer hors-ligne, classer Important, revenir en ligne : une tâche, classée", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx);
    await page.setOffline(true);
    await page.evaluate(send("C5"));
    await captured(page);
    await page.evaluate(`document.querySelector("#main-view .task-unsorted .task-important").click()`);
    await page.waitFor(`!!document.querySelector("#main-view .priority-card .task-row")`, { timeout: 15000, label: "la tâche dans Important" });
    const left = await backOnline(ctx);
    const mine = rows(fake, "C5", user.id);
    log(`    sur le serveur : ${mine.length}, important : ${mine.map((t) => t.important).join(", ")}`);
    must(mine.length === 1, `sur le serveur : ${mine.length} fois`);
    must(mine[0]?.important === true, "la tâche n'est pas classée Important");
    must(left.length === 0, `restées en file : ${left.length}`);
  }],

  ["en ligne lent, second appui pendant la capture : une seule tâche", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx);
    fake.setDelay(SLOW_NET_MS);
    await page.evaluate(send("C6", { later: { ms: AGAIN_MS, value: null } }));
    await captured(page);
    await pause(3 * SLOW_NET_MS); // une seconde création aurait eu le temps d'arriver
    log(`    sur le serveur : ${rows(fake, "C6", user.id).length}`);
    must(rows(fake, "C6", user.id).length === 1, `sur le serveur : ${rows(fake, "C6", user.id).length} fois`);
  }],

  ["texte ajouté pendant la capture : gardé dans le champ, le premier envoyé une fois", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx);
    fake.setDelay(SLOW_NET_MS);
    await page.evaluate(send("C7 première", { later: { ms: AGAIN_MS, value: "C7 première\nC7 seconde" } }));
    await captured(page);
    await pause(3 * SLOW_NET_MS);
    const first = rows(fake, "C7 première", user.id).length;
    const second = rows(fake, "C7 seconde", user.id).length;
    const field = await page.evaluate(`document.getElementById("capture-input").value`);
    log(`    sur le serveur : première ${first}, seconde ${second} ; champ : ${JSON.stringify(field)}`);
    must(first === 1, `la première sur le serveur : ${first} fois`);
    must(second === 0, `la seconde envoyée pendant la capture : ${second} fois`);
    must(field === "C7 seconde", `le champ contient ${JSON.stringify(field)}`);
  }],

  ["même texte envoyé de nouveau après la capture : deux tâches", async (ctx, must, log) => {
    const { page, fake } = ctx;
    const { user } = await start(ctx);
    await page.setOffline(true);
    for (let i = 0; i < 2; i += 1) {
      await page.evaluate(send("C8"));
      await page.waitFor(`document.getElementById("capture-input").value === ""`, { timeout: WAIT_MS, label: "le champ vidé" });
      await pause(500);
    }
    await backOnline(ctx);
    log(`    sur le serveur : ${rows(fake, "C8", user.id).length}`);
    must(rows(fake, "C8", user.id).length === 2, `sur le serveur : ${rows(fake, "C8", user.id).length} fois`);
  }],

  // Cas anormal (repère abîmé) : il fixe ce que fait l'app aujourd'hui.
  ["repère d'un autre compte : jamais de tâche chez lui, la file n'est pas bloquée", async (ctx, must, log) => {
    const { page, fake, appOrigin } = ctx;
    const other = seedAccount(fake).user;
    const { user } = await start(ctx);

    // Renvoi sans nouvel événement de session : le compte connecté reçoit la tâche.
    await page.setOffline(true);
    await page.evaluate(pointMarkerAt(other.id));
    await page.evaluate(send("C9 renvoi"));
    await captured(page);
    const left = await backOnline(ctx);
    log(`    renvoi : compte connecté ${rows(fake, "C9 renvoi", user.id).length}, autre compte ${rows(fake, "C9 renvoi", other.id).length}, en file ${left.length}`);
    must(rows(fake, "C9 renvoi", user.id).length === 1, `chez le compte connecté : ${rows(fake, "C9 renvoi", user.id).length}`);
    must(rows(fake, "C9 renvoi", other.id).length === 0, "la tâche est partie chez l'autre compte");
    must(left.length === 0, `restées en file : ${left.length}`);

    // Réouverture avant le renvoi : « autre compte », la copie et la file sont effacées.
    await page.setOffline(true);
    await page.evaluate(send("C9 réouverture"));
    await captured(page);
    fake.setMode("down"); // le retour du réseau ne doit pas envoyer la file avant la réouverture
    await page.setOffline(false);
    await pause(1500);
    await page.evaluate(pointMarkerAt(other.id));
    fake.setMode("online");
    await page.goto(`${appOrigin}/`);
    await toMain(page);
    await pause(3000);
    const after = await page.evaluate(QUEUE);
    log(`    réouverture : sur le serveur ${rows(fake, "C9 réouverture").length}, en file ${after.length} (tâche perdue sans message)`);
    must(rows(fake, "C9 réouverture").length === 0, "la tâche a été envoyée alors que le compte avait changé");
    must(after.length === 0, `restées en file : ${after.length}`);
  }],

  ["mention « Ajout en cours… » : visible pendant la capture, effacée à la fin, sans saut", async (ctx, must, log) => {
    const { page, fake } = ctx;
    await start(ctx);
    await page.evaluate(BREAKABLE);
    for (const width of [320, 375, 390]) {
      const at = `à ${width} px`;
      await page.resize(width, 844);
      await pause(500);

      // Capture réussie, réseau lent.
      await page.evaluate(IDLE);
      const idle = await page.evaluate(STATUS);
      const before = await page.evaluate(LAYOUT);
      must(idle !== null, `${at} : aucun élément #capture-status`);
      must(idle?.role === "status", `${at} : pas de role="status"`);
      must(idle?.text === "" && idle?.rendered, `${at} : au repos, la mention doit être vide et rester dans la page (pour VoiceOver)`);
      fake.setDelay(STATUS_NET_MS);
      await page.evaluate(send(`C10 ${width}`));
      await pause(300);
      const during = await page.evaluate(STATUS);
      const middle = await page.evaluate(LAYOUT);
      await page.waitFor(`document.getElementById("capture-input").value === ""`, { timeout: WAIT_MS, label: "le champ vidé" });
      const end = await page.evaluate(STATUS);
      fake.setDelay(0);
      await pause(1500);
      const after = await page.evaluate(LAYOUT);
      must(during?.text === STATUS_TEXT, `${at} : pendant la capture, mention ${JSON.stringify(during?.text ?? null)}`);
      must(during?.readable === true, `${at} : mention illisible (cachée, coupée, hors écran ou sur le champ ou « + »)`);
      must(end?.text === "", `${at} : à la fin, mention ${JSON.stringify(end?.text ?? null)}`);
      const moved = shifts(before, middle);
      const left = shifts(before.frame, after.frame);
      must(moved.length === 0, `${at} : la mise en page bouge pendant la capture (${moved.join(", ")})`);
      must(left.length === 0, `${at} : la mise en page a bougé après la capture (${left.join(", ")})`);

      // Capture en échec : ni le serveur ni la file n'acceptent la tâche.
      await page.evaluate(`window.__breakCapture = true`);
      await page.evaluate(send(`C10 erreur ${width}`));
      await pause(300);
      const failing = await page.evaluate(STATUS);
      await page.waitFor(`document.getElementById("app-error").textContent !== ""`, { timeout: WAIT_MS, label: "le message d'erreur" });
      await pause(300);
      const failed = await page.evaluate(STATUS);
      const field = await page.evaluate(`document.getElementById("capture-input").value`);
      await page.evaluate(`window.__breakCapture = false`);
      must(failing?.text === STATUS_TEXT, `${at}, erreur : pendant la capture, mention ${JSON.stringify(failing?.text ?? null)}`);
      must(failed?.text === "", `${at}, erreur : après l'erreur, mention ${JSON.stringify(failed?.text ?? null)}`);
      must(field === `C10 erreur ${width}`, `${at}, erreur : le champ contient ${JSON.stringify(field)}`);
      log(`    ${at} : pendant ${JSON.stringify(during?.text ?? null)}, mise en page ${moved.length + left.length ? "déplacée" : "stable"}`);
    }
    await page.resize(390, 844);
  }],
];

export async function run(ctx) {
  const { page, fake, appOrigin, log } = ctx;
  const failures = [];
  const startWidth = await page.evaluate("window.innerWidth");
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
    await page.resize(startWidth);
  }
  if (failures.length) throw new Error(`${failures.length} point(s) en échec : ${failures.join(" ; ")}`);
}
