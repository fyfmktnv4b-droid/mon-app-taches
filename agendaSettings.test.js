import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// agendaSettings.js ne fait que DESSINER le bloc « Google Agenda » des Réglages
// (la logique est dans agendaLink.js et agendaLogic.js). Ces tests relisent son
// code ; le dessin lui-même est vérifié dans Chrome par le banc (agenda.js).
const read = (file) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
const code = (file) => read(file).split("\n").map((line) => (line.trim().startsWith("//") ? "" : line.replace(/\s\/\/ .*$/, ""))).join("\n");

test("agendaSettings.js never builds HTML from text: no innerHTML, outerHTML, insertAdjacentHTML, document.write, inline style", () => {
  const source = code("agendaSettings.js");
  for (const forbidden of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\.style\b/, /setAttribute\(\s*["']style/, /setAttribute\(\s*["']on/]) {
    assert.doesNotMatch(source, forbidden);
  }
  assert.match(source, /textContent/);
});

test("every id of the bench contract is drawn (scripts/bench/scenarios/agenda.js)", () => {
  const source = code("agendaSettings.js");
  for (const id of ["agenda-settings", "agenda-link", "agenda-link-hint", "agenda-reconnect", "agenda-unlink", "agenda-unlink-confirm",
    "agenda-status", "agenda-calendars-count", "agenda-calendars-open", "agenda-calendars", "agenda-calendars-status"]) {
    assert.ok(source.includes(`"${id}"`), id);
  }
  assert.match(source, /dataset\.calendarId/, "les cases portent data-calendar-id");
  assert.match(source, /role: "status"/, "les messages sont annoncés (role=status)");
});

test("no French text written in agendaSettings.js: every text comes from agendaLogic.js or settingsLogic.js", () => {
  const literals = [...code("agendaSettings.js").matchAll(/"([^"\\]*)"|'([^'\\]*)'/g)].map((m) => m[1] ?? m[2]);
  const odd = literals.filter((s) => !/^[a-z0-9.\-/[\]=]*$/i.test(s));
  assert.deepEqual(odd, [], "chaîne qui ressemble à un texte affiché");
  assert.match(code("agendaSettings.js"), /SETTINGS_TEXTS\./);
});

test("the list of agendas is kept from one draw to the next (a saved box never redraws it)", () => {
  const source = code("agendaSettings.js");
  assert.match(source, /const choice = /, "zone du choix créée une fois au montage");
  const start = source.indexOf("function draw(");
  const draw = source.slice(start, source.indexOf("\n  }\n", start));
  assert.ok(start !== -1 && draw.length > 0, "draw() doit rester lisible");
  for (const line of draw.split("\n").filter((l) => l.includes("choice."))) {
    assert.match(line, /state !== "active"/, `le dessin ne touche la zone du choix que si le lien n'est plus actif : ${line.trim()}`);
  }
});

test("« Oui, délier »: onUnlinked is called after the unlink, and only if the link is really gone", () => {
  const source = code("agendaSettings.js");
  assert.match(source, /export function mountAgendaSettings\(container, \{ userId, isOnline, onUnlinked = \(\) => \{\} \}\)/);
  assert.match(source, /agendaLink\.unlink\(userId\)\.then\(\(\) => \{ if \(agendaLink\.snapshot\(\)\.link\?\.linked === false\) onUnlinked\(\); \}\)/);
});

// unlink() peut rejeter (le redessin, appelé par changed(), n'est pas protégé),
// et onUnlinked() aussi : jamais de promesse rejetée sans gestion.
test("« Oui, délier »: a rejected unlink or onUnlinked is caught, never left unhandled", () => {
  const source = code("agendaSettings.js");
  assert.match(source, /agendaLink\.unlink\(userId\)\.then\(\(\) => \{ if \(agendaLink\.snapshot\(\)\.link\?\.linked === false\) onUnlinked\(\); \}\)\.catch\(\(err\) => console\.error\(err\)\);/);
});

// agendaLink.js n'écrit jamais dans la console : un redessin des Réglages qui
// plante lui est signalé par onError, et c'est ici qu'il part vers la console.
test("the link controller reports a failing Settings redraw to the console, from here only", () => {
  const source = code("agendaSettings.js");
  const wiring = source.slice(source.indexOf("createAgendaLink({"), source.indexOf("});", source.indexOf("createAgendaLink({")));
  assert.match(wiring, /\n  onChange: \(\) => redraw\(\),\n  onError: \(err\) => console\.error\(err\),\n$/);
});

// --- Branchement dans app.js ----------------------------------------------------------------

const app = () => code("app.js");
const fnBody = (name) => {
  const text = app();
  const start = text.search(new RegExp(`(?:async\\s+)?function ${name}\\(`));
  assert.ok(start !== -1, `function ${name}`);
  const end = text.indexOf("\n}\n", start);
  return text.slice(start, end);
};

test("app.js takes the Google return at start, at the top level, before any wait", () => {
  assert.match(app(), /import \{[^}]*agendaLink[^}]*mountAgendaSettings[^}]*\} from "\.\/agendaSettings\.js";/);
  assert.match(app(), /^agendaLink\.takeReturn\(\);$/m, "relevé au premier niveau du module");
});

test("app.js opens Settings after a Google return, before the Bilan request (D7), without the welcome screen", () => {
  const body = fnBody("showWelcome");
  const agenda = body.indexOf("agendaLink.takeSettingsRequest()");
  assert.ok(agenda !== -1 && agenda < body.indexOf("if (bilanRequested)"));
  assert.ok(agenda < body.indexOf("welcomeSection.hidden = false"));
});

test("app.js tells agendaLink when the session is verified, and when it is gone", () => {
  assert.match(fnBody("handleAuthEvent"), /agendaLink\.sessionVerified\(/);
  assert.match(fnBody("showAuth"), /agendaLink\.signedOut\(\)/);
});

test("app.js reports an abandoned link on pageshow (restored page) and on return to the foreground (D5)", () => {
  assert.match(app(), /addEventListener\("pageshow", \(event\) => \{\s*if \(event\.persisted\) agendaLink\.cameBack\(\);/);
  const listeners = app().split('document.addEventListener("visibilitychange"').slice(1).map((rest) => rest.slice(0, rest.indexOf("\n});")));
  assert.ok(listeners.some((body) => /if \(document\.visibilityState === "visible"\) \{[^}]*agendaLink\.cameBack\(\);/.test(body)),
    "au retour au premier plan (visible), et seulement là");
});

test("app.js: Settings wait for the agenda « status » AGENDA_STATUS_WAIT_MS at most, never for the network itself, online and offline", () => {
  const body = fnBody("renderSettingsView");
  assert.match(app(), /import \{[^}]*\bAGENDA_STATUS_WAIT_MS\b[^}]*\} from "\.\/screenSwap\.js";/);
  const opening = body.indexOf("agendaLink.openSettings(");
  assert.ok(opening !== -1 && opening < body.indexOf("getSettings()"), "copie et status partent en même temps que la lecture des réglages");
  // La seule attente liée à l'agenda : la réponse « status », plafonnée.
  assert.match(body, /const agendaSettled = \(\) => \(agendaOpening \? settlesWithin\(agendaOpening\.status, AGENDA_STATUS_WAIT_MS\) : Promise\.resolve\(\)\);/);
  const agendaAwaits = body.split("\n").filter((line) => /\bawait\b/.test(line) && /agenda/i.test(line)).map((line) => line.trim());
  assert.deepEqual(agendaAwaits, ["await agendaSettled();", "await agendaSettled();"], "aucune autre attente de l'agenda (ni openSettings, ni status sans plafond)");
  const mounts = [...body.matchAll(/mountAgendaSettings\(/g)].map((m) => m.index);
  assert.equal(mounts.length, 2, "en ligne et hors-ligne");
  // Chaque dessin (hors-ligne, puis en ligne) a sa propre attente plafonnée,
  // après le dessin précédent ; passé le plafond, le bloc se met à jour sur place.
  let from = 0;
  for (const at of mounts) {
    const wait = body.indexOf("await agendaSettled();", from);
    assert.ok(wait !== -1 && wait < at, "attente plafonnée avant chaque dessin");
    from = at;
  }
});

test("agendaSettings.js: a tab storage that refuses access (private browsing) neither breaks the import nor the return check", async () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("SecurityError : accès refusé"); } });
  try {
    const { agendaLink } = await import("./agendaSettings.js");
    assert.equal(agendaLink.takeReturn(), false);
    assert.equal(agendaLink.takeSettingsRequest(), false);
    assert.equal(agendaLink.signedOut(), "");
  } finally {
    if (had) Object.defineProperty(globalThis, "sessionStorage", had);
    else delete globalThis.sessionStorage;
  }
});
