// Page de retour de Google : agenda-retour.html + agendaReturn.js.
// Le code et le state ne vont QUE dans le stockage de l'onglet, sous une clé
// fixe, et la page part toujours vers la même adresse. Rien dans la console,
// rien dans la page, aucun appel réseau, aucune adresse tirée des paramètres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RETURN_DESTINATION, RETURN_KEY, RETURN_MAX_AGE_MS } from "./agendaLogic.js";
import { leaveReturnPage, takeAgendaReturn } from "./agendaReturn.js";

const STATE = "A".repeat(43);
const NOW = Date.parse("2026-11-24T09:00:00.000Z");
const read = (name) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

function fakeStorage({ broken = null } = {}) {
  const items = new Map();
  const guard = (op) => { if (broken === "all" || broken === op) throw new Error(`stockage ${op} indisponible`); };
  return {
    items,
    getItem: (key) => { guard("get"); return items.has(key) ? items.get(key) : null; },
    setItem: (key, value) => { guard("set"); items.set(key, String(value)); },
    removeItem: (key) => { guard("remove"); items.delete(key); },
  };
}

// Fausse adresse : note chaque départ, quel que soit le moyen employé.
function fakeLocation(search, pathname = "/agenda-retour.html") {
  const moves = [];
  return {
    moves,
    pathname,
    search,
    replace: (url) => moves.push(["replace", url]),
    assign: (url) => moves.push(["assign", url]),
    reload: () => moves.push(["reload"]),
    set href(url) { moves.push(["href", url]); },
    get href() { return `https://app.example.test${pathname}${search}`; },
  };
}

// Toute écriture dans la console pendant `run` est notée.
async function consoleWrites(run) {
  const written = [];
  const saved = {};
  for (const name of ["log", "info", "warn", "error", "debug", "trace", "dir", "table"]) {
    saved[name] = console[name];
    console[name] = (...args) => written.push([name, ...args]);
  }
  try {
    await run();
  } finally {
    Object.assign(console, saved);
  }
  return written;
}

function leave(search, storage = fakeStorage()) {
  const location = fakeLocation(search);
  leaveReturnPage({ location, storage, now: NOW });
  return { location, storage };
}

test("approval: code and state go to the tab storage under the fixed key, then the page leaves for ./index.html", () => {
  const { location, storage } = leave(`?code=4%2F0abc&state=${STATE}&scope=x&authuser=0`);
  assert.deepEqual(JSON.parse(storage.items.get(RETURN_KEY)), { kind: "granted", code: "4/0abc", state: STATE, at: NOW });
  assert.deepEqual([...storage.items.keys()], [RETURN_KEY], "une seule clé");
  assert.deepEqual(location.moves, [["replace", "./index.html"]]);
});

test("refusal and other answers from Google: only the kind is kept, never the state nor Google's text", () => {
  const denied = leave(`?error=access_denied&state=${STATE}&error_description=secret`);
  assert.deepEqual(JSON.parse(denied.storage.items.get(RETURN_KEY)), { kind: "denied", at: NOW });
  const failed = leave(`?error=server_error&state=${STATE}`);
  assert.deepEqual(JSON.parse(failed.storage.items.get(RETURN_KEY)), { kind: "failed", at: NOW });
  assert.deepEqual(failed.location.moves, [["replace", "./index.html"]]);
});

test("opened directly, or with odd parameters: nothing kept (an older entry is removed), same destination", () => {
  for (const search of ["", "?", `?code=abc&state=${STATE}&state=${STATE}`, "?code=abc&state=court", `?code=${"x".repeat(2049)}&state=${STATE}`,
    `?code=abc&state=${STATE}&pad=${"x".repeat(4096)}`, `?code=abc&error=access_denied&state=${STATE}`]) {
    const storage = fakeStorage();
    storage.items.set(RETURN_KEY, JSON.stringify({ kind: "granted", code: "ancien", state: STATE, at: NOW - 1000 }));
    const { location } = leave(search, storage);
    assert.equal(storage.items.size, 0, search.slice(0, 60));
    assert.deepEqual(location.moves, [["replace", "./index.html"]], search.slice(0, 60));
  }
});

test("the destination never comes from the address: no open redirect", () => {
  for (const search of [`?code=abc&state=${STATE}&next=https://example.test/`, "?redirect=https://example.test/", "?continue=//example.test",
    `?error=access_denied&state=${STATE}&redirect_uri=https://example.test/`, "?returnTo=javascript:alert(1)"]) {
    assert.deepEqual(leave(search).location.moves, [["replace", RETURN_DESTINATION]], search);
  }
});

test("storage unavailable: the page still leaves, once, and throws nothing", () => {
  for (const storage of [fakeStorage({ broken: "all" }), fakeStorage({ broken: "set" }), fakeStorage({ broken: "remove" }), null, undefined]) {
    const location = fakeLocation(`?code=abc&state=${STATE}`);
    assert.doesNotThrow(() => leaveReturnPage({ location, storage, now: NOW }));
    assert.deepEqual(location.moves, [["replace", "./index.html"]]);
  }
});

test("nothing is ever written to the console, even when everything fails", async () => {
  const written = await consoleWrites(async () => {
    leave(`?code=SECRET-CODE&state=${STATE}`);
    leave(`?error=access_denied&state=${STATE}`);
    leave("?code=abc&state=court");
    leave(`?code=SECRET-CODE&state=${STATE}`, fakeStorage({ broken: "all" }));
    const storage = fakeStorage({ broken: "remove" });
    storage.items.set(RETURN_KEY, "{cassé");
    takeAgendaReturn({ storage, now: NOW });
  });
  assert.deepEqual(written, []);
});

// --- Reprise par l'app (étape 9) --------------------------------------------------------------

test("takeAgendaReturn: gives the entry once and erases it as it reads it", () => {
  const { storage } = leave(`?code=abc&state=${STATE}`);
  assert.deepEqual(takeAgendaReturn({ storage, now: NOW + 1000 }), { kind: "granted", code: "abc", state: STATE, at: NOW });
  assert.equal(storage.items.has(RETURN_KEY), false, "effacée à la lecture");
  assert.equal(takeAgendaReturn({ storage, now: NOW + 2000 }), null, "un rechargement ne la rejoue pas");
});

test("takeAgendaReturn: a stale or malformed entry is erased too, and gives nothing", () => {
  for (const [raw, now] of [[JSON.stringify({ kind: "denied", at: NOW }), NOW + RETURN_MAX_AGE_MS + 1], ["{cassé", NOW], [JSON.stringify({ kind: "autre", at: NOW }), NOW]]) {
    const storage = fakeStorage();
    storage.items.set(RETURN_KEY, raw);
    assert.equal(takeAgendaReturn({ storage, now }), null, raw);
    assert.equal(storage.items.size, 0, raw);
  }
});

test("takeAgendaReturn: an entry that cannot be erased is not used (it could be replayed)", () => {
  const storage = fakeStorage();
  storage.items.set(RETURN_KEY, JSON.stringify({ kind: "granted", code: "abc", state: STATE, at: NOW }));
  storage.removeItem = () => { throw new Error("effacement impossible"); };
  assert.equal(takeAgendaReturn({ storage, now: NOW }), null);
  assert.equal(takeAgendaReturn({ storage: fakeStorage({ broken: "all" }), now: NOW }), null);
  assert.equal(takeAgendaReturn({ storage: null, now: NOW }), null);
});

// --- Le fichier chargé par la page ---------------------------------------------------------------

async function loadOnPage(pathname, search, { storageThrows = false } = {}) {
  const location = fakeLocation(search, pathname);
  const storage = fakeStorage();
  const saved = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  globalThis.location = location;
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get: () => { if (storageThrows) throw new Error("SecurityError"); return storage; },
  });
  try {
    await import(`./agendaReturn.js?page=${encodeURIComponent(pathname)}&n=${Math.random()}`);
  } finally {
    delete globalThis.location;
    if (saved) Object.defineProperty(globalThis, "sessionStorage", saved);
    else delete globalThis.sessionStorage;
  }
  return { location, storage };
}

test("loaded by agenda-retour.html, the file does its job by itself", async () => {
  const { location, storage } = await loadOnPage("/mon-app/agenda-retour.html", `?code=abc&state=${STATE}`);
  assert.deepEqual(location.moves, [["replace", "./index.html"]]);
  assert.equal(JSON.parse(storage.items.get(RETURN_KEY)).code, "abc");
  const blocked = await loadOnPage("/mon-app/agenda-retour.html", `?code=abc&state=${STATE}`, { storageThrows: true });
  assert.deepEqual(blocked.location.moves, [["replace", "./index.html"]], "stockage refusé : on part quand même");
});

test("loaded anywhere else (the app importing takeAgendaReturn), the file moves nothing and keeps nothing", async () => {
  for (const pathname of ["/mon-app/", "/mon-app/index.html", "/mon-app/agenda-retour.html/x"]) {
    const { location, storage } = await loadOnPage(pathname, `?code=abc&state=${STATE}`);
    assert.deepEqual(location.moves, [], pathname);
    assert.equal(storage.items.size, 0, pathname);
  }
});

test("agendaReturn.js: no console, no page, no network, no SDK, no other way out", () => {
  const source = read("agendaReturn.js").split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
  for (const forbidden of [/\bconsole\b/, /\bdocument\b/, /\bfetch\b/, /XMLHttpRequest/, /sendBeacon/, /WebSocket/, /supabase/i, /innerHTML/,
    /\.assign\s*\(/, /\.href\s*=/, /window\.open/, /\bimport\s*\(/, /localStorage/, /\bpostMessage\b/]) {
    assert.doesNotMatch(source, forbidden);
  }
  const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["./agendaLogic.js"]);
});

// --- La page ---------------------------------------------------------------------------------

test("agenda-retour.html: only its own script and style.css, nothing from another site", () => {
  const html = read("agenda-retour.html");
  assert.match(html, /<html lang="fr">/);
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  assert.deepEqual(scripts, ['<script type="module" src="agendaReturn.js">']);
  const links = [...html.matchAll(/<link\b[^>]*>/g)].map((m) => m[0]);
  assert.deepEqual(links, ['<link rel="stylesheet" href="style.css">']);
  assert.doesNotMatch(html, /https?:|\/\/|\bsrc="(?!agendaReturn\.js")|<img|<iframe|<a\b/, "rien d'autre n'est chargé");
});

test("agenda-retour.html: without its script, a 44 px button leads back to the fixed address, in « tu »", () => {
  const html = read("agenda-retour.html");
  const form = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";
  assert.match(form, /<form class="screen-footer" method="get" action="\.\/index\.html">/);
  assert.match(form, /<button type="submit" class="screen-close">Revenir à l'app<\/button>/);
  assert.equal(form.includes(`action="${RETURN_DESTINATION}"`), true);
  assert.doesNotMatch(form, /<input/, "aucun champ : rien n'est renvoyé");
  const rule = read("style.css").match(/\.screen-close, \.screen-close:hover \{([^}]*)\}/)?.[1] ?? "";
  assert.ok(Number(rule.match(/min-height:\s*(\d+)px/)?.[1]) >= 44, "le bouton réutilisé fait au moins 44 px");
  const text = html.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(text, /erreur|\bvous\b/i);
  assert.match(text, /\btu\b|\bton\b|\bta\b/i);
});
