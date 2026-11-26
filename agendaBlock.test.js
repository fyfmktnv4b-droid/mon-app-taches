import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// agendaBlock.js ne fait que DESSINER le bandeau « Aujourd'hui dans l'agenda »
// (la logique est dans agendaReads.js et agendaLogic.js). Ces tests relisent
// son code et le branchement dans app.js ; le dessin lui-même est vérifié dans
// Chrome par le banc (scripts/bench/scenarios/agenda.js, points 6 à 14).
const read = (file) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
const code = (file) => read(file).split("\n").map((line) => (line.trim().startsWith("//") ? "" : line.replace(/\s\/\/ .*$/, ""))).join("\n");
const block = () => code("agendaBlock.js");
const app = () => code("app.js");
const fnBody = (source, name) => {
  const start = source.search(new RegExp(`(?:async\\s+)?function ${name}\\(`));
  assert.ok(start !== -1, `function ${name}`);
  return source.slice(start, source.indexOf("\n}\n", start));
};

// --- Le dessin --------------------------------------------------------------------------------

test("agendaBlock.js never builds HTML from text: no innerHTML, outerHTML, insertAdjacentHTML, document.write, inline style", () => {
  for (const forbidden of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\.style\b/, /setAttribute\(\s*["']style/, /setAttribute\(\s*["']on/]) {
    assert.doesNotMatch(block(), forbidden);
  }
  assert.match(block(), /textContent/);
  assert.match(block(), /createElement\(/);
});

test("every class of the bench contract is drawn (scripts/bench/scenarios/agenda.js)", () => {
  for (const name of ["agenda-toggle", "agenda-summary", "agenda-copy", "agenda-day", "agenda-list", "agenda-event", "agenda-event-time", "agenda-event-title", "agenda-reconnect", "agenda-note"]) {
    assert.ok(block().includes(`"${name}"`), name);
  }
  assert.match(block(), /"aria-expanded"/, "la ligne repliée dit si elle est dépliée");
  assert.match(block(), /"aria-pressed"/, "le bouton du jour montré est marqué");
  assert.match(block(), /dataset\.day = /, "les boutons de jour portent data-day");
});

test("no French text written in agendaBlock.js: every text comes from agendaLogic.js", () => {
  const literals = [...block().matchAll(/"([^"\\]*)"|'([^'\\]*)'/g)].map((m) => m[1] ?? m[2]);
  const odd = literals.filter((s) => !/^[a-z0-9.\-/[\]=]*$/i.test(s));
  assert.deepEqual(odd, [], "chaîne qui ressemble à un texte affiché");
  for (const used of ["EMPTY_DAY_TEXT", "SETTINGS_TEXTS.reconnectButton", "dayLabel("]) assert.ok(block().includes(used), used);
});

test("the empty-day text appears only for a day known and empty, inside the unfolded list", () => {
  assert.match(block(), /if \(view\.emptyDay\)/);
});

test("« Reconnecter » relaunches the link (agendaLink.start) and is greyed when the session is not verified (Q5)", () => {
  assert.match(block(), /agendaLink\.start\(/);
  assert.match(block(), /\.disabled = view\.reconnectDisabled/);
});

test("the controller is built on the real door, the local copy, the device zone and the server gate", () => {
  assert.match(block(), /createAgendaReads\(\{/);
  assert.match(block(), /api: agendaApi/);
  assert.match(block(), /cache: \{ read: getAgendaCache, saveRead: saveAgendaRead, saveLink: saveAgendaLink, clear: clearAgendaCache \}/);
  assert.match(block(), /timeZone: deviceTimeZone/);
  assert.match(block(), /const online = \(\) => serverAllowed\(\) && /, "pas de lecture tant que la session n'est pas vérifiée");
  assert.match(block(), /isOnline: online,/);
  assert.match(block(), /agendaReads\.view\(\{ online: serverAllowed\(\) \}\)/, "« Reconnecter » grisé tant que la session n'est pas vérifiée");
});

test("the banner is redrawn in place on each change, only while it is in the page", () => {
  assert.match(block(), /onChange: \(\) => redraw\(\)/);
  assert.match(block(), /if \(host\.isConnected\) draw\(/);
});

// agendaReads.js n'écrit jamais dans la console : un dessin du bandeau qui
// plante lui est signalé par onError, et c'est ici qu'il part vers la console.
test("the banner controller reports a failing drawing to the console, from here only", () => {
  const source = block();
  const wiring = source.slice(source.indexOf("createAgendaReads({"), source.indexOf("});", source.indexOf("createAgendaReads({")));
  assert.match(wiring, /\n  onChange: \(\) => redraw\(\),\n  onError: \(err\) => console\.error\(err\),\n$/);
});

// --- Branchement dans app.js ----------------------------------------------------------------

test("app.js imports the banner and keeps ONE #agenda-block element from one render to the next", () => {
  assert.match(app(), /import \{[^}]*agendaReads[^}]*mountAgendaBlock[^}]*\} from "\.\/agendaBlock\.js";/);
  assert.match(app(), /^const agendaHost = document\.createElement\("section"\);$/m, "créé une fois, au premier niveau");
  assert.match(app(), /^agendaHost\.id = "agenda-block";$/m);
  const body = fnBody(app(), "renderMainView");
  assert.doesNotMatch(body, /createElement\("section"\)/, "jamais recréé au rendu");
  assert.match(body, /<div id="routine-slot"><\/div>\s*<div id="agenda-slot"><\/div>/, "juste sous la routine");
  assert.match(body, /querySelector\("#agenda-slot"\)\.replaceWith\(agendaHost\)/);
});

test("app.js: on arrival only, the local copy is read with the tasks, AGENDA_COPY_WAIT_MS at most", () => {
  assert.match(app(), /import \{[^}]*\bAGENDA_COPY_WAIT_MS\b[^}]*\} from "\.\/screenSwap\.js";/);
  const body = fnBody(app(), "renderMainView");
  assert.match(body, /const agendaCopy = arriving && agendaUser \? settlesWithin\(agendaReads\.arrive\(agendaUser\), AGENDA_COPY_WAIT_MS\) : null;/);
  assert.match(body, /await Promise\.all\(\[loadTasks\(\), readRoutineBlock\(\), agendaCopy\]\)/, "en même temps que les tâches et la routine");
  assert.match(fnBody(app(), "render"), /renderMainView\(\{ arriving: loading \}\)/, "arrivée = changement d'écran ; un simple redessin n'arrive pas");
});

test("app.js never awaits the agenda network: no await on refresh or on the controller other than the capped copy", () => {
  const awaits = app().split("\n").filter((line) => /\bawait\b/.test(line) && /agenda/i.test(line)).map((line) => line.trim());
  assert.deepEqual(awaits, [
    "const [allTasks, routineData] = await Promise.all([loadTasks(), readRoutineBlock(), agendaCopy]);",
    "await agendaSettled();",
    "await agendaSettled();",
  ]);
  assert.doesNotMatch(app(), /await agendaReads\.refresh/);
});

test("app.js: the read starts AFTER the draw (refresh after mountAgendaBlock), on arrival only", () => {
  const body = fnBody(app(), "renderMainView");
  const mount = body.indexOf("mountAgendaBlock(agendaHost");
  const refresh = body.indexOf("agendaReads.refresh(");
  assert.ok(mount !== -1 && refresh > mount, "lecture après le dessin du bandeau");
  assert.ok(refresh > body.indexOf("setHeader("), "lecture après le dessin de l'écran");
  assert.match(body, /if \(arriving && agendaUser\) \{\s*agendaReads\.refresh\(agendaUser, agendaTrigger\);\s*agendaTrigger = "arrive";\s*\}/);
});

test("app.js: the first arrival after the welcome screen is an entry (« enter »)", () => {
  assert.match(fnBody(app(), "showWelcome"), /agendaTrigger = "enter";/);
});

test("app.js: sign-out empties the banner and resets the controller (forgetShownData)", () => {
  const body = fnBody(app(), "forgetShownData");
  assert.match(body, /agendaHost\.replaceChildren\(\);/);
  assert.match(body, /agendaHost\.hidden = true;/);
  assert.match(body, /agendaReads\.reset\(\);/);
  assert.ok(body.indexOf("mainView.innerHTML = \"\"") < body.indexOf("agendaReads.reset()"), "le bandeau a quitté la page avant la remise à zéro");
});

test("app.js: back to the foreground on « Aujourd'hui », the controller is told (« foreground »)", () => {
  const listeners = app().split('document.addEventListener("visibilitychange"').slice(1).map((rest) => rest.slice(0, rest.indexOf("\n});")));
  const withRefresh = listeners.filter((body) => body.includes("agendaReads.refresh("));
  assert.equal(withRefresh.length, 1);
  assert.match(withRefresh[0], /if \(document\.visibilityState !== "visible"\) return;/, "seulement au retour visible");
  assert.match(withRefresh[0], /if \(!appSection\.hidden && currentView === "main" && agendaAccount\(\)\) agendaReads\.refresh\(agendaAccount\(\), "foreground"\);/);
});

test("app.js: a successful « Délier » in Settings resets the banner controller (both Settings mounts)", () => {
  const body = fnBody(app(), "renderSettingsView");
  const mounts = [...body.matchAll(/mountAgendaSettings\(mainView, \{ userId: agendaUser, isOnline: agendaOnline, onUnlinked: \(\) => agendaReads\.reset\(\) \}\)/g)];
  assert.equal(mounts.length, 2, "en ligne et hors-ligne");
});

// --- Style ----------------------------------------------------------------------------------------

// `button:hover` (vert foncé) est plus fort qu'une simple classe : sur iPhone, le
// survol reste après un toucher. Chaque bouton du bandeau porte donc son :hover
// dans la même règle (convention de `.screen-close, .screen-close:hover`) :
// au survol, exactement l'aspect normal ; le jour choisi reste sauge.
test("style.css: the banner buttons look the same under :hover (same rule), the chosen day stays sage", () => {
  const css = read("style.css");
  const rule = (selectors) => {
    const found = css.match(new RegExp(`^${selectors.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "m"));
    assert.ok(found, selectors);
    return found[1];
  };
  assert.match(rule(".agenda-toggle, .agenda-toggle:hover"), /background: transparent;/);
  assert.match(rule(".agenda-day, .agenda-reconnect, .agenda-day:hover, .agenda-reconnect:hover"), /background: var\(--cream\);/);
  assert.match(rule('.agenda-day[aria-pressed="true"], .agenda-day[aria-pressed="true"]:hover'), /background: var\(--sage-soft\);/);
});

// --- Service worker -------------------------------------------------------------------------------

test("both new files are in ASSETS (D1), without a version change in this commit", () => {
  const sw = read("service-worker.js");
  for (const file of ["./agendaReads.js", "./agendaBlock.js"]) assert.ok(sw.includes(`"${file}"`), file);
});
