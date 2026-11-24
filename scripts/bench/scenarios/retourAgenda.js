// Scénario « page de retour de Google » (agenda-retour.html), dans Chrome.
// Google y renvoie le navigateur avec ?code=…&state=… ; ici, le scénario ouvre
// directement ces adresses (le faux Google n'est pas nécessaire pour ça).
//
// Vérifie, pour un accord, un refus, une ouverture directe, des paramètres
// étranges et une adresse qui tente de choisir la destination :
//   - arrivée sur /index.html, adresse sans paramètres, et UNE seule entrée
//     d'historique ajoutée. Attention : Chrome remplace aussi l'entrée quand
//     un script change de page avant la fin du chargement, même avec
//     location.assign ; ce point ne distingue donc pas replace d'assign
//     (agendaReturn.test.js le fait, sous Node) ;
//   - document.referrer vide sur index.html (no-referrer) ;
//   - le stockage de l'onglet : l'entrée attendue, ou rien ;
//   - le code n'apparaît ni dans la console (pages de retour et de l'app), ni
//     dans la page, ni dans localStorage, ni dans aucune requête du journal
//     autre que celle de la page de retour elle-même.
// Le scénario tourne dans un ONGLET NEUF : Chrome plafonne l'historique d'un
// onglet à 50 entrées, et l'onglet principal y arrive après les autres scénarios.
// L'entrée rangée est notée par le BANC (script injecté avant ceux de index.html,
// jamais un fichier de l'app), dans une variable de la page : jamais écrite dans
// un fichier ni dans le rapport (les messages ne citent que sa nature et ses champs).
// Ne vérifie pas : le service worker (le banc tourne sans), Safari, le vrai
// Google, l'en-tête Referer des fichiers chargés (le journal ne note pas les
// en-têtes ; document.referrer et la CSP testée sous Node le couvrent).
import assert from "node:assert/strict";
import { RETURN_KEY } from "../../../agendaLogic.js";

export const name = "page de retour de Google : adresse nettoyée, destination fixe, rien qui fuit";

const STATE = "B".repeat(21) + "-" + "c".repeat(21); // 43 caractères, comme le serveur
const CONSOLE_KEY = "__banc.console";

// Avant tout code de chaque page : la console est recopiée dans le stockage de
// l'onglet, qui survit au passage de la page de retour à index.html.
const RECORD_CONSOLE = `(() => {
  for (const name of ["log", "info", "warn", "error", "debug", "trace", "dir", "table"]) {
    const original = console[name];
    console[name] = (...args) => {
      try {
        const seen = JSON.parse(sessionStorage.getItem(${JSON.stringify(CONSOLE_KEY)}) || "[]");
        seen.push(name + " " + args.map((a) => { try { return typeof a === "string" ? a : JSON.stringify(a); } catch (_e) { return String(a); } }).join(" "));
        sessionStorage.setItem(${JSON.stringify(CONSOLE_KEY)}, JSON.stringify(seen));
      } catch (_e) { /* rien */ }
      return original.apply(console, args);
    };
  }
})();`;

// Avant tout script de index.html (injecté par le banc) : l'entrée telle que la
// page de retour l'a laissée, avant que l'app ne la relève et l'efface.
const NOTE_KEY = "__bancEntreeRetour";
const NOTE_RETURN = `(() => {
  if (!location.pathname.endsWith("/index.html")) return;
  let value = null;
  try { value = sessionStorage.getItem(${JSON.stringify(RETURN_KEY)}); } catch (_e) { /* rien */ }
  Object.defineProperty(globalThis, ${JSON.stringify(NOTE_KEY)}, { value, enumerable: false });
})();`;

// Nature et champs d'une entrée notée, jamais ses valeurs (pour les messages).
function shape(raw) {
  if (raw === null) return "aucune";
  try {
    const entry = JSON.parse(raw);
    return `${entry?.kind ?? "?"} : ${Object.keys(entry ?? {}).sort().join(", ")}`;
  } catch (_e) {
    return "illisible";
  }
}

export async function run({ fake, appOrigin, log, openTab }) {
  const page = await openTab();
  try {
    await runInTab({ page, fake, appOrigin, log });
  } finally {
    await page.close();
  }
}

async function runInTab({ page, fake, appOrigin, log }) {
  await page.addInitScript(RECORD_CONSOLE);
  await page.addInitScript(NOTE_RETURN);
  const problems = [];
  const must = (ok, message) => { if (!ok) problems.push(message); };

  async function visit(label, search, { before = null } = {}) {
    await page.goto(`${appOrigin}/__bench/probe.html`);
    await page.evaluate(`(() => {
      sessionStorage.clear();
      ${before ? `sessionStorage.setItem(${JSON.stringify(RETURN_KEY)}, ${JSON.stringify(JSON.stringify(before))});` : ""}
      return true;
    })()`);
    const historyBefore = await page.evaluate("history.length");
    must(historyBefore < 49, `${label} : historique de l'onglet presque plein (${historyBefore}), mesure impossible`);
    const firstEntry = fake.entries.length;
    await page.goto(`${appOrigin}/agenda-retour.html${search}`);
    await page.waitFor(`location.pathname.endsWith("/index.html")`, { timeout: 10000, label: `${label} : arrivée sur index.html` });
    // L'app (étape 9) relève l'entrée au démarrage et l'efface du stockage de l'onglet.
    try {
      await page.waitFor(`sessionStorage.getItem(${JSON.stringify(RETURN_KEY)}) === null`, { timeout: 5000 });
    } catch (_err) {
      must(false, `${label} : l'app n'a pas relevé et effacé l'entrée`);
    }
    const seen = await page.evaluate(`({
      path: location.pathname, search: location.search, hash: location.hash,
      referrer: document.referrer, history: history.length,
      entry: globalThis[${JSON.stringify(NOTE_KEY)}] ?? null,
      console: sessionStorage.getItem(${JSON.stringify(CONSOLE_KEY)}) || "[]",
      page: document.documentElement.outerHTML,
      local: JSON.stringify({ ...localStorage }),
    })`);
    must(seen.search === "" && seen.hash === "", `${label} : adresse pas nettoyée (${seen.search}${seen.hash})`);
    must(seen.referrer === "", `${label} : document.referrer = « ${seen.referrer} »`);
    must(seen.history === historyBefore + 1, `${label} : ${seen.history - historyBefore} entrées d'historique ajoutées (1 attendue : la page de retour est remplacée)`);
    return { ...seen, entries: fake.entries.slice(firstEntry) };
  }

  // Le code ne doit être nulle part, sauf dans la demande de la page de retour.
  function noLeak(label, code, seen) {
    must(!seen.console.includes(code), `${label} : le code est dans la console`);
    must(!seen.page.includes(code), `${label} : le code est dans la page`);
    must(!seen.local.includes(code), `${label} : le code est dans localStorage`);
    const carrying = seen.entries.filter((e) => e.target.includes(code));
    must(carrying.length === 1 && /\/agenda-retour\.html\?/.test(carrying[0].target),
      `${label} : requêtes portant le code : ${carrying.map((e) => `${e.server} ${e.target.split("?")[0]}`).join(", ") || "aucune"}`);
  }

  // 1. Accord.
  const code = `CODE-BANC-${Date.now()}`;
  const granted = await visit("accord", `?code=${code}&state=${STATE}&scope=x&authuser=0`);
  const entry = JSON.parse(granted.entry ?? "null");
  must(entry?.kind === "granted" && entry.code === code && entry.state === STATE && Number.isFinite(entry.at),
    `accord : entrée rangée inattendue (${shape(granted.entry)})`);
  must(Object.keys(entry ?? {}).sort().join() === "at,code,kind,state", "accord : l'entrée contient autre chose que kind, code, state, at");
  noLeak("accord", code, granted);
  log(`accord : /index.html sans paramètres, referrer vide, 1 entrée d'historique, entrée rangée (kind, code, state, at) ; code absent de la console, de la page, de localStorage et des ${granted.entries.length - 1} autres requêtes`);

  // 2. Refus.
  const denied = await visit("refus", `?error=access_denied&state=${STATE}&error_description=texte-de-google`);
  must(denied.entry !== null && JSON.parse(denied.entry).kind === "denied" && !denied.entry.includes(STATE) && !denied.entry.includes("texte-de-google"),
    `refus : entrée inattendue (${shape(denied.entry)})`);
  log("refus : seule la nature du retour est rangée (ni state, ni texte de Google)");

  // 3. Ouverture directe, et paramètres étranges : rien de rangé, une ancienne entrée retirée.
  const old = { kind: "granted", code: "ANCIEN", state: STATE, at: Date.now() - 1000 };
  for (const [label, search] of [
    ["ouverture directe", ""],
    ["state doublé", `?code=x&state=${STATE}&state=${STATE}`],
    ["state mal formé", "?code=x&state=court"],
    ["adresse trop longue", `?code=x&state=${STATE}&pad=${"x".repeat(4100)}`],
  ]) {
    const odd = await visit(label, search, { before: old });
    must(odd.entry === null, `${label} : entrée restante (${shape(odd.entry)})`);
  }
  log("ouverture directe, state doublé ou mal formé, adresse trop longue : /index.html, rien de rangé, ancienne entrée retirée");

  // 4. Une adresse qui essaie de choisir la destination.
  for (const search of [`?code=x&state=${STATE}&next=https://example.test/`, "?redirect=https://example.test/&continue=//example.test"]) {
    const hostile = await visit("destination imposée", search);
    must(hostile.path.endsWith("/index.html"), `destination imposée : arrivée sur ${hostile.path}`);
    must(!hostile.entries.some((e) => /example\.test/.test(e.target.split("?")[0])), "destination imposée : une requête est partie vers example.test");
  }
  log("next=, redirect=, continue= : toujours /index.html, aucune requête vers l'adresse proposée");

  if (problems.length) throw new Error(`${problems.length} problème(s) :\n    ${problems.join("\n    ")}`);
}
