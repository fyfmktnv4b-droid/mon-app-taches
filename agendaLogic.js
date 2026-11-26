// Règles pures de l'agenda Google (publication 1) : quel jour montrer, quels
// textes écrire, quand relire, comment lire la réponse de la fonction serveur
// et le retour de Google.
//
// « Pure » : même paramètres, même résultat. Ce fichier ne touche ni l'écran,
// ni le réseau, ni le stockage, et ne lit jamais l'horloge de lui-même : l'heure
// (`now`, une Date) et le fuseau (`timeZone`) arrivent toujours en paramètres.
// Il sert à agendaBlock.js (le dessin) et aux Réglages, qui font le reste.
//
// Le contrat avec la fonction serveur est écrit en tête de
// scripts/bench/fakeAgenda.js ; les textes suivent ceux que le scénario
// « Agenda » du banc attend. L'app TUTOIE : tous les textes sont au « tu ».
import { localDateString, localMinutesOfDay } from "./localDate.js";

export const EVENING_HOUR = 20; // à partir de 20:00 (heure locale), on montre « Demain »
export const REFRESH_AFTER_MS = 5 * 60 * 1000; // retour au premier plan : relire au-delà de 5 minutes
export const REQUEST_TIMEOUT_MS = 6000; // l'app abandonne un appel à la fonction après 6 s
// Même valeur que GOOGLE_AUTH_ORIGIN du serveur (un test les compare).
export const GOOGLE_AUTH_ORIGIN = "https://accounts.google.com";

const MAX_TITLE_LENGTH = 200;
const MAX_RETRY_SECONDS = 3600;
const DEFAULT_RETRY_SECONDS = 60;
const MAX_CODE_LENGTH = 2048;
const STATE_FORMAT = /^[A-Za-z0-9_-]{43}$/; // même règle que le serveur (isPlausibleState)
const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const NO_TITLE = "(sans titre)";

export const LINK_HINT = "Coche les deux cases sur l'écran de Google : sans elles, l'agenda ne peut pas s'afficher.";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// --- Quel jour afficher --------------------------------------------------------------

// Avant 20:00 heure locale : Aujourd'hui ; ensuite : Demain. L'appelant ne
// l'utilise qu'au dépliage du bandeau et à l'arrivée sur Aujourd'hui, jamais
// pour changer un bandeau déjà ouvert.
export function dayToShow(now, timeZone) {
  return localMinutesOfDay(now, timeZone) >= EVENING_HOUR * 60 ? "tomorrow" : "today";
}

export const dayLabel = (day) => (day === "tomorrow" ? "Demain" : "Aujourd'hui");

// Date locale (AAAA-MM-JJ) du jour montré, d'après la date locale d'aujourd'hui.
export function dayDateOf(localDate, day) {
  return shiftDate(localDate, day === "tomorrow" ? 1 : 0);
}

// La date locale décalée de `days` jours ("" si `localDate` n'est pas AAAA-MM-JJ).
function shiftDate(localDate, days) {
  if (typeof localDate !== "string" || !LOCAL_DATE.test(localDate)) return "";
  const [year, month, date] = localDate.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
}

// --- Textes --------------------------------------------------------------------------

// count : nombre d'événements du jour, ou null quand on ne sait pas (jamais
// « aucun » dans ce cas : « aucun » veut dire « le jour est connu et vide »).
export function summaryText(day, count) {
  const base = `${dayLabel(day)} dans l'agenda`;
  if (!Number.isInteger(count) || count < 0) return base;
  return `${base} · ${count === 0 ? "aucun" : count}`;
}

// L'heure de lecture de la copie, dans le fuseau de l'appareil :
//   lue aujourd'hui : « copie de 08:12 » ; hier : « copie d'hier 20:14 » ;
//   un autre jour : « copie du 14/11 à 11:00 » (jamais présentée comme récente).
// `localDate` : la date locale d'aujourd'hui (AAAA-MM-JJ), donnée par l'appelant.
export function copyLabel(fetchedAt, timeZone, localDate) {
  if (typeof fetchedAt !== "string") return "";
  const instant = new Date(fetchedAt);
  if (Number.isNaN(instant.getTime())) return "";
  const minutes = localMinutesOfDay(instant, timeZone);
  const pad = (n) => String(n).padStart(2, "0");
  const time = `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  const readOn = localDateString(instant, timeZone);
  if (readOn === localDate) return `copie de ${time}`;
  if (readOn === shiftDate(localDate, -1)) return `copie d'hier ${time}`;
  const [, month, date] = readOn.split("-");
  return `copie du ${date}/${month} à ${time}`;
}

// Minutes d'attente à écrire : les secondes arrondies VERS LE HAUT, 1 au moins.
export function waitMinutes(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return 1;
  return Math.max(1, Math.ceil(seconds / 60));
}

// « N agendas choisis », sans les noms (ils ne se lisent que dans l'écran de choix).
export function calendarsCountText(count, calendarList) {
  if (calendarList === false) return "Agenda principal seulement";
  if (!Number.isInteger(count) || count < 0) return "";
  return count < 2 ? `${count} agenda choisi` : `${count} agendas choisis`;
}

// --- Liste d'événements ----------------------------------------------------------------

function cleanTitle(value) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (text === "") return NO_TITLE;
  return text.length > MAX_TITLE_LENGTH ? `${text.slice(0, MAX_TITLE_LENGTH - 1)}…` : text;
}

// Les événements d'un jour de la réponse `days`, triés par heure puis par
// titre. Les « toute la journée » et ceux de 24 h ou plus ne viennent jamais :
// le serveur les écarte. Une entrée mal formée est ignorée. Les titres sont du
// TEXTE : l'appelant les pose avec textContent, jamais avec innerHTML.
export function eventsOfDay(days, dayDate) {
  if (!isObject(days) || !Object.hasOwn(days, dayDate) || !Array.isArray(days[dayDate])) return [];
  return days[dayDate]
    .filter((e) => isObject(e) && typeof e.id === "string" && e.id !== "" && typeof e.start === "string" && CLOCK_TIME.test(e.start))
    .map((e) => ({ id: e.id, time: e.start, title: cleanTitle(e.title) }))
    .sort((a, b) => (a.time === b.time ? a.title.localeCompare(b.title, "fr") : a.time < b.time ? -1 : 1));
}

// --- Le bandeau ----------------------------------------------------------------------------

// Tout ce que le bandeau écrit, en texte, d'après l'état connu.
//   link      : "none" | "active" | "reconnect" (d'après « status » ou la dernière lecture)
//   reply     : résultat de classifyReply pour la dernière lecture, ou null
//   copy      : { fetchedAt, days } (copie locale) ou null
//   day       : "today" | "tomorrow", choisi par l'appelant
//   localDate : la date locale d'aujourd'hui
// Un jour qui n'est pas dans la copie compte comme « pas de copie » : jamais
// « aucun » quand on ne sait pas.
export function bannerView({ link, reply = null, copy = null, day, localDate, timeZone }) {
  const hidden = { visible: false, summary: "", copy: "", note: "", reconnect: false, events: [] };
  const kind = reply?.kind ?? null;
  if (link === "none" || kind === "not_linked") return hidden;
  const reconnect = link === "reconnect" || kind === "needs_reconnect";

  const dayDate = dayDateOf(localDate, day);
  const known = isObject(copy) && isObject(copy.days) && Object.hasOwn(copy.days, dayDate) && Array.isArray(copy.days[dayDate]);
  const events = known ? eventsOfDay(copy.days, dayDate) : [];
  const summary = summaryText(day, known ? events.length : null);
  // La copie est dite « copie » tant que la lecture du moment n'a pas réussi.
  const copyText = known && kind !== "ok" ? copyLabel(copy.fetchedAt, timeZone, localDate) : "";

  let note = "";
  if (reconnect) note = "Google Agenda te demande de te reconnecter.";
  else if (!known) note = missingNote(reply);
  return { visible: true, summary, copy: copyText, note, reconnect, events };
}

// Jour déplié, connu et sans événement : jamais « rien de prévu », puisque les
// événements « toute la journée » ne sont pas affichés (texte validé, Q4).
export const EMPTY_DAY_TEXT = "Aucun événement avec une heure ce jour-là.";

function missingNote(reply) {
  switch (reply?.kind) {
    case "rate_limited": return `Agenda déjà lu à l'instant, nouvel essai dans ${waitMinutes(reply.seconds)} min.`;
    case "offline": return "Pas de réseau : l'agenda n'est pas disponible pour l'instant.";
    case "unavailable":
    case "other": return "Agenda momentanément indisponible.";
    default: return "Agenda pas encore lu.";
  }
}

// --- Réponse de la fonction serveur ----------------------------------------------------------

// Secondes d'attente d'un en-tête Retry-After : entier de 1 à 3600, 60 si illisible.
export function retryAfterSeconds(header) {
  if (typeof header !== "string" || !/^\d+$/.test(header.trim())) return DEFAULT_RETRY_SECONDS;
  return Math.min(MAX_RETRY_SECONDS, Math.max(1, Number(header.trim())));
}

// reply : { status, body, retryAfter } d'une réponse, ou { error } quand il n'y en a pas
// ("offline" : hors-ligne ; "timeout" : 6 s dépassées ; "network" : coupure).
// Rend { kind } : ok | not_linked | needs_reconnect | rate_limited (+ seconds) | unavailable | offline | other.
export function classifyReply(reply) {
  if (!isObject(reply)) return { kind: "other" };
  if (reply.error !== undefined) {
    if (reply.error === "offline") return { kind: "offline" };
    return { kind: reply.error === "timeout" || reply.error === "network" ? "unavailable" : "other" };
  }
  const { status, body } = reply;
  if (status === 200 && isObject(body)) {
    if (body.linked === false) return { kind: "not_linked" };
    if (body.linked === true && body.status === "needs_reconnect") return { kind: "needs_reconnect" };
    if (body.linked === true && body.status === "active" && isObject(body.days)) return { kind: "ok" };
    return { kind: "other" };
  }
  if (status === 409 && isObject(body)) {
    if (body.error === "needs_reconnect") return { kind: "needs_reconnect" };
    if (body.error === "not_linked") return { kind: "not_linked" };
    return { kind: "other" };
  }
  if (status === 429) return { kind: "rate_limited", seconds: retryAfterSeconds(reply.retryAfter) };
  if (typeof status === "number" && status >= 500) return { kind: "unavailable" };
  return { kind: "other" };
}

// --- Quand relire ------------------------------------------------------------------------------

// linked : le lien est actif ; online : l'appareil a du réseau ; now : Date ;
// lastReadAt, retryUntil : instants en millisecondes, ou null ;
// trigger : "enter" (entrée dans l'app, après le dessin) | "foreground" (retour au premier plan) ;
// busy : un changement d'écran ou une lecture est en cours.
export function shouldRead({ linked, online, now, lastReadAt = null, retryUntil = null, trigger, busy }) {
  const no = (reason) => ({ read: false, reason });
  if (!linked) return no("not_linked");
  if (!online) return no("offline");
  if (busy) return no("busy");
  const nowMs = now.getTime();
  if (typeof retryUntil === "number" && nowMs < retryUntil) return no("waiting_retry");
  if (trigger === "enter") return { read: true, reason: "go" };
  if (trigger !== "foreground") return no("unknown_trigger");
  if (typeof lastReadAt !== "number") return { read: true, reason: "go" };
  const elapsed = nowMs - lastReadAt;
  return elapsed < 0 || elapsed > REFRESH_AFTER_MS ? { read: true, reason: "go" } : no("recent");
}

// --- Retour de Google ----------------------------------------------------------------------------

// `search` : la partie « ?… » de l'adresse de la page de retour.
// Rend { kind: "granted", code, state } | { kind: "denied", state } (access_denied)
// | { kind: "failed", state } (autre erreur de Google) | { kind: "invalid" }.
export function parseReturn(search) {
  const invalid = { kind: "invalid" };
  if (typeof search !== "string") return invalid;
  const params = new URLSearchParams(search);
  for (const name of ["code", "state", "error"]) if (params.getAll(name).length > 1) return invalid;
  const state = params.get("state");
  if (state === null || !STATE_FORMAT.test(state)) return invalid;
  const code = params.get("code");
  const error = params.get("error");
  if (error !== null) return code !== null ? invalid : { kind: error === "access_denied" ? "denied" : "failed", state };
  if (code === null || code === "" || code.length > MAX_CODE_LENGTH) return invalid;
  return { kind: "granted", code, state };
}

// Page de retour (agenda-retour.html, voir agendaReturn.js). Elle range au plus
// une entrée dans le stockage de l'onglet, puis part TOUJOURS vers la même
// adresse : jamais une adresse lue dans les paramètres.
export const RETURN_PAGE_PATH = "/agenda-retour.html"; // celle qu'exigent le serveur et le banc
export const RETURN_DESTINATION = "./index.html";
export const RETURN_KEY = "mon-app-taches.agendaReturn";
export const RETURN_MAX_AGE_MS = 10 * 60 * 1000; // durée de vie d'un state côté serveur
const MAX_RETURN_SEARCH = 4096;
const RETURN_KINDS = ["granted", "denied", "failed"];

// Ce que la page range pour l'adresse `search`, à l'instant `nowMs` (nombre) :
// accord { kind: "granted", code, state, at } ; refus ou autre retour de Google
// { kind: "denied" | "failed", at } (ni state, ni texte de Google) ; sinon null.
export function returnEntry(search, nowMs) {
  if (typeof search !== "string" || search.length > MAX_RETURN_SEARCH || !Number.isFinite(nowMs)) return null;
  const parsed = parseReturn(search);
  if (parsed.kind === "granted") return { kind: "granted", code: parsed.code, state: parsed.state, at: nowMs };
  if (parsed.kind === "denied" || parsed.kind === "failed") return { kind: parsed.kind, at: nowMs };
  return null;
}

// Relit l'entrée rangée (`raw`, le texte du stockage) à l'instant `nowMs` :
// la même forme que returnEntry, si elle a 10 minutes au plus ; sinon null.
export function readReturnEntry(raw, nowMs) {
  if (typeof raw !== "string" || !Number.isFinite(nowMs)) return null;
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(entry) || !RETURN_KINDS.includes(entry.kind) || !Number.isFinite(entry.at)) return null;
  const age = nowMs - entry.at;
  if (age < 0 || age > RETURN_MAX_AGE_MS) return null;
  if (entry.kind !== "granted") return { kind: entry.kind, at: entry.at };
  const { code, state } = entry;
  const codeOk = typeof code === "string" && code !== "" && code.length <= MAX_CODE_LENGTH;
  if (!codeOk || typeof state !== "string" || !STATE_FORMAT.test(state)) return null;
  return { kind: "granted", code, state, at: entry.at };
}

// Textes communs des Réglages (liaison, Délier, choix des agendas).
const UNAVAILABLE = "Google Agenda ne répond pas pour l'instant. Réessaie dans un moment.";
const OFFLINE = "Pas de réseau. Réessaie quand tu es connecté.";
const EXPIRED = "Le lien avec Google a expiré ou n'est plus valable. Recommence.";
const tooMany = (retryAfter) => `Trop d'essais pour l'instant. Réessaie dans ${waitMinutes(retryAfterSeconds(retryAfter))} min.`;

// Réponse sans contenu utile : coupure, délai dépassé, ou panne (5xx). « offline »
// n'en fait pas partie : hors-ligne, la demande n'est jamais partie.
const isLost = (reply) => isObject(reply)
  && (reply.error === "timeout" || reply.error === "network" || (typeof reply.status === "number" && reply.status >= 500));

// Message des Réglages après la liaison. input : { returned: "denied" | "failed" | "invalid" | "expired" }
// (retour de Google refusé, illisible, ou resté trop longtemps sans session),
// ou la réponse de « finish » ({ status, body, retryAfter } ou { error }).
export function linkMessage(input) {
  const generic = SETTINGS_TEXTS.linkNotDone;
  if (!isObject(input)) return generic;
  if (input.returned === "denied") return "Tu as refusé l'accès : rien n'est lié. Tu peux recommencer quand tu veux.";
  if (input.returned === "failed") return "Google n'a pas pu finir la liaison. Recommence.";
  if (input.returned === "invalid") return "Le retour de Google n'est pas valable. Recommence.";
  if (input.returned === "expired") return EXPIRED;
  if (input.error !== undefined) {
    if (input.error === "offline") return OFFLINE;
    return input.error === "timeout" || input.error === "network" ? UNAVAILABLE : generic;
  }
  const { status, body } = input;
  if (status === 200 && isObject(body)) {
    return body.calendarList === false
      ? "Google Agenda est lié à ton agenda principal seulement : tu n'as pas donné le droit de voir la liste de tes agendas."
      : "Google Agenda est lié.";
  }
  if (status === 400 && isObject(body)) {
    if (body.error === "events_scope_refused") return "Rien n'est lié : sans le droit de lire les événements, l'agenda ne peut rien afficher. Recommence et coche les deux cases.";
    if (["bad_state", "state_expired", "bad_code"].includes(body.error)) return EXPIRED;
    return generic;
  }
  if (status === 429) return tooMany(input.retryAfter);
  if (typeof status === "number" && status >= 500) return UNAVAILABLE;
  return generic;
}

// --- Réglages ---------------------------------------------------------------------------------------

// Tous les textes fixes du bloc « Google Agenda » des Réglages, au même endroit.
export const SETTINGS_TEXTS = Object.freeze({
  title: "Google Agenda",
  notLinked: "Pas encore lié. L'app peut afficher tes événements du jour, en lecture seule.",
  active: "Lié, en lecture seule : l'app ne modifie jamais ton agenda. Les événements « toute la journée » ne sont pas affichés.",
  reconnect: "Google Agenda te demande de te reconnecter.",
  linking: "Liaison avec Google en cours…",
  unknown: "L'état de Google Agenda n'est pas disponible pour l'instant.",
  offline: "Pas de réseau : tu pourras changer la liaison une fois connecté.",
  linkButton: "Lier Google Agenda",
  reconnectButton: "Reconnecter",
  unlinkButton: "Délier",
  unlinkQuestion: "Délier Google Agenda ? Tes événements ne s'afficheront plus dans l'app.",
  unlinkConfirm: "Oui, délier",
  unlinkCancel: "Garder le lien",
  calendarsButton: "Choisir les agendas",
  calendarsTitle: "Agendas à afficher",
  calendarsLoading: "Lecture de tes agendas…",
  calendarsPrimaryOnly: "Seul ton agenda principal est disponible. Pour en choisir d'autres, relance la liaison. Coche les deux cases.",
  keepOneCalendar: "Garde au moins un agenda coché : sinon l'agenda n'aurait rien à montrer.",
  noName: "(sans nom)",
  linkNotDone: "La liaison n'a pas abouti. Réessaie.",
  signInFirst: "Connecte-toi, puis relance la liaison avec Google depuis les Réglages.",
});

const isCount = (value) => Number.isInteger(value) && value >= 0;
const isIdList = (value) => Array.isArray(value) && value.every((id) => typeof id === "string");

// Ce que dit « status » (la base seulement) : { linked: false }, ou
// { linked: true, status: "active" | "reconnect", calendarList, selectedCount } ;
// null quand la réponse ne dit rien d'utilisable (état inconnu).
export function readStatus(reply) {
  if (!isObject(reply) || reply.status !== 200 || !isObject(reply.body)) return null;
  const { body } = reply;
  if (body.linked === false) return { linked: false };
  if (body.linked !== true || typeof body.calendarList !== "boolean" || !isIdList(body.selected)) return null;
  const status = body.status === "active" ? "active" : body.status === "needs_reconnect" ? "reconnect" : null;
  if (!status) return null;
  return { linked: true, status, calendarList: body.calendarList, selectedCount: body.selected.length };
}

// La même forme, d'après la copie locale (getAgendaCache, storage.js), ou null.
export function linkFromCache(cache) {
  if (!isObject(cache) || (cache.status !== "active" && cache.status !== "reconnect")) return null;
  const calendarList = cache.calendarList ?? null;
  const selectedCount = cache.selectedCount ?? null;
  if (calendarList !== null && typeof calendarList !== "boolean") return null;
  if (selectedCount !== null && !isCount(selectedCount)) return null;
  return { linked: true, status: cache.status, calendarList, selectedCount };
}

// Ce que montre le bloc « Google Agenda » des Réglages.
//   link       : readStatus / linkFromCache, ou null (inconnu)
//   busy       : null | "starting" | "finishing" | "unlinking"
//   online     : la session est vérifiée (sinon : boutons grisés)
//   confirming : « Délier » a été touché, la question est posée
// Jamais « pas lié » sans le savoir : inconnu ou « finish » en cours ont leur ligne.
export function agendaSettingsView({ link = null, busy = null, online = true, confirming = false } = {}) {
  const buttons = { link: false, reconnect: false, unlink: false, calendars: false };
  const view = { state: "unknown", line: SETTINGS_TEXTS.unknown, hint: "", count: "", offline: online ? "" : SETTINGS_TEXTS.offline, buttons, disabled: !online || busy !== null, confirm: null };
  if (busy === "finishing") return { ...view, state: "linking", line: SETTINGS_TEXTS.linking, disabled: true };
  if (!isObject(link)) return view;
  if (link.linked === false) {
    buttons.link = true;
    return { ...view, state: "none", line: SETTINGS_TEXTS.notLinked, hint: LINK_HINT };
  }
  const reconnect = link.status === "reconnect";
  const count = calendarsCountText(link.selectedCount, link.calendarList);
  if (reconnect) buttons.reconnect = true;
  else buttons.calendars = true;
  const confirm = confirming ? { question: SETTINGS_TEXTS.unlinkQuestion, yes: SETTINGS_TEXTS.unlinkConfirm, no: SETTINGS_TEXTS.unlinkCancel } : null;
  buttons.unlink = !confirm;
  return reconnect
    ? { ...view, state: "reconnect", line: SETTINGS_TEXTS.reconnect, hint: LINK_HINT, count, confirm }
    : { ...view, state: "active", line: SETTINGS_TEXTS.active, count, confirm };
}

// Réponse de « start » : { url } (l'écran d'accord de Google, rien d'autre), ou { message }.
export function startResult(reply) {
  if (isObject(reply) && reply.status === 200) {
    return isObject(reply.body) && isGoogleAuthUrl(reply.body.url) ? { url: reply.body.url } : { message: SETTINGS_TEXTS.linkNotDone };
  }
  return { message: linkMessage(reply) };
}

// Message après « finish ». Une réponse perdue (délai, coupure, panne) ne dit
// pas si le lien a été fait : « status », lu ensuite, tranche (`link`).
export function messageAfterFinish(finishReply, link) {
  if (isLost(finishReply) && isObject(link) && link.linked === true && link.status === "active") {
    return linkMessage({ status: 200, body: { calendarList: link.calendarList } });
  }
  return linkMessage(finishReply);
}

// Le retour de Google gardé en mémoire est-il encore utilisable (10 min au plus) ?
export function isReturnFresh(entry, nowMs) {
  if (!isObject(entry) || !Number.isFinite(entry.at) || !Number.isFinite(nowMs)) return false;
  const age = nowMs - entry.at;
  return age >= 0 && age <= RETURN_MAX_AGE_MS;
}

// Départ vers Google sans retour (retour arrière, feuille Google fermée) :
// vrai s'il y a eu un départ et qu'aucun « start » ni « finish » n'est en cours.
export function linkAbandoned({ startedAt, inFlight } = {}) {
  return Number.isFinite(startedAt) && inFlight !== true;
}

// --- Délier ----------------------------------------------------------------------------------------

// La copie locale part dès que le serveur répond « plus lié », révocation
// confirmée ou non. Sans cette réponse, elle reste.
export function unlinkClearsCopy(reply) {
  return isObject(reply) && reply.status === 200 && isObject(reply.body) && reply.body.linked === false;
}

export function unlinkMessage(reply) {
  if (unlinkClearsCopy(reply)) {
    return reply.body.revoked === true
      ? "Google Agenda est délié."
      : "Google Agenda est délié de l'app. Google n'a pas confirmé : tu peux retirer l'accès dans ton compte Google.";
  }
  if (isObject(reply) && reply.error === "offline") return "Pas de réseau : le lien reste en place. Réessaie quand tu es connecté.";
  if (isLost(reply)) return UNAVAILABLE;
  if (isObject(reply) && reply.status === 429) return tooMany(reply.retryAfter);
  return "Le lien n'a pas pu être défait. Réessaie.";
}

// --- Choix des agendas ------------------------------------------------------------------------------

function cleanName(value) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (text === "") return SETTINGS_TEXTS.noName;
  return text.length > MAX_TITLE_LENGTH ? `${text.slice(0, MAX_TITLE_LENGTH - 1)}…` : text;
}

// Liste de « calendars » (sans choix) : { calendarList, calendars: [{ id, name, primary, selected }] },
// ou null. Les noms sont du TEXTE : l'appelant les pose avec textContent.
export function readCalendars(reply) {
  if (!isObject(reply) || reply.status !== 200 || !isObject(reply.body)) return null;
  const { calendarList, calendars } = reply.body;
  if (typeof calendarList !== "boolean" || !Array.isArray(calendars)) return null;
  const seen = new Set();
  const list = [];
  for (const c of calendars) {
    if (!isObject(c) || typeof c.id !== "string" || c.id === "" || seen.has(c.id)) continue;
    seen.add(c.id);
    list.push({ id: c.id, name: cleanName(c.summary), primary: c.primary === true, selected: c.selected === true });
  }
  return { calendarList, calendars: list };
}

// Choix gardé par le serveur après un enregistrement, ou null.
export function readSavedSelection(reply) {
  if (!isObject(reply) || reply.status !== 200 || !isObject(reply.body) || reply.body.ok !== true) return null;
  return isIdList(reply.body.selected) ? [...reply.body.selected] : null;
}

// Une case touchée : { selected } à envoyer, ou { refused, message } pour la
// dernière case cochée (zéro agenda : le bandeau dirait « aucun » à tort).
export function toggleCalendar(selected, id, checked) {
  const current = Array.isArray(selected) ? selected : [];
  if (checked) return { selected: current.includes(id) ? [...current] : [...current, id] };
  if (!current.includes(id)) return { selected: [...current] };
  if (current.length === 1) return { refused: true, message: SETTINGS_TEXTS.keepOneCalendar };
  return { selected: current.filter((c) => c !== id) };
}

// Un 409 : le lien a changé ailleurs. "reconnect" | "none" | null.
export function linkChange(reply) {
  if (!isObject(reply) || reply.status !== 409 || !isObject(reply.body)) return null;
  if (reply.body.error === "needs_reconnect") return "reconnect";
  if (reply.body.error === "not_linked") return "none";
  return null;
}

// purpose : "list" (ouverture du choix) ou "save" (une case enregistrée).
export function calendarsMessage(reply, purpose) {
  if (isObject(reply) && reply.error === "offline") return OFFLINE;
  if (isLost(reply)) return UNAVAILABLE;
  if (isObject(reply) && reply.status === 429) return tooMany(reply.retryAfter);
  const change = linkChange(reply);
  if (change === "reconnect") return SETTINGS_TEXTS.reconnect;
  if (change === "none") return "Google Agenda n'est plus lié à l'app.";
  return purpose === "list" ? "La liste de tes agendas n'a pas pu être lue. Réessaie." : "Ton choix n'a pas été enregistré. Réessaie.";
}

// --- Adresse de Google -----------------------------------------------------------------------------

// Le seul endroit où l'app envoie la personne : l'écran d'accord de Google, en https.
export function isGoogleAuthUrl(url) {
  if (typeof url !== "string") return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.origin === GOOGLE_AUTH_ORIGIN && parsed.username === "" && parsed.password === "" && parsed.pathname.startsWith("/o/oauth2/");
}
