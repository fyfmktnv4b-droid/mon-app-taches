// Règles pures de la fonction serveur « agenda » (liaison Google Agenda,
// publication 1). Aucun réseau, aucune base, aucun module propre à Node ou à
// Deno : index.ts fournit les accès (base, Google, horloge), ce fichier décide.
// Le contrat d'échange avec l'app est écrit en tête de
// scripts/bench/fakeAgenda.js ; les tables sont celles de la migration 0008.

export const PROVIDER = "google";
export const ACTIONS = ["start", "finish", "status", "calendars", "events", "unlink"];

// Les deux droits demandés, et rien d'autre. Ce sont des noms (identifiants),
// pas des adresses appelées.
export const SCOPE_LIST = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
export const SCOPE_EVENTS = "https://www.googleapis.com/auth/calendar.events.readonly";
export const REQUESTED_SCOPES = [SCOPE_LIST, SCOPE_EVENTS];

const toMs = (value) => (value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : Number.NaN);
const toBase64url = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

// ---------------------------------------------------------------------------
// State : valeur au hasard qui accompagne l'aller-retour chez Google. Elle
// prouve que le retour répond bien à une demande faite par CE compte.
// ---------------------------------------------------------------------------

// Durée de vie : c'est la base qui la fixe (défaut de expires_at, migration 0008).
export const STATE_TTL_MINUTES = 10;
const STATE_FORMAT = /^[A-Za-z0-9_-]{43}$/;

// 32 octets au hasard, en base64url (43 caractères).
export function newState() {
  return toBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

// Avant toute recherche en base : une valeur mal formée n'est même pas hachée.
export const isPlausibleState = (value) => typeof value === "string" && STATE_FORMAT.test(value);

// Empreinte SHA-256 en hexadécimal minuscule : la seule forme rangée en base
// (contrainte calendar_oauth_states_hash). Le state lui-même n'y est jamais.
export async function hashState(state) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// `row` : la ligne que la base vient de RÉSERVER pour cet appel (index.ts la
// marque « utilisée » en une seule instruction, et ne reçoit rien si elle est
// inconnue ou déjà utilisée : un state ne sert donc qu'une fois). Retourne
// null si le state est bon, sinon l'erreur du contrat.
export function checkClaimedState(row, { userId, now }) {
  if (!row || row.user_id !== userId || row.provider !== PROVIDER) return "bad_state";
  const expiresAt = toMs(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) return "state_expired";
  return null;
}

// ---------------------------------------------------------------------------
// Limites par compte
// ---------------------------------------------------------------------------

export const LINKS_PER_HOUR = 5;
export const READ_INTERVAL_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// createdAts : dates de création des state du compte (chaque « Lier » en crée
// un). Au plus 5 par heure glissante.
export function linkAllowed(createdAts, now) {
  const nowMs = now.getTime();
  const recent = (Array.isArray(createdAts) ? createdAts : []).map(toMs)
    .filter((t) => Number.isFinite(t) && t > nowMs - HOUR_MS)
    .map((t) => Math.min(t, nowMs))
    .sort((a, b) => b - a);
  if (recent.length < LINKS_PER_HOUR) return { allowed: true };
  return { allowed: false, retryAfterSeconds: Math.ceil((recent[LINKS_PER_HOUR - 1] + HOUR_MS - nowMs) / 1000) };
}

// lastReadAt : colonne last_read_at. Au plus une lecture de Google par minute.
export function readAllowed(lastReadAt, now) {
  const last = toMs(lastReadAt);
  if (!Number.isFinite(last)) return { allowed: true };
  const elapsed = Math.max(0, now.getTime() - last);
  if (elapsed >= READ_INTERVAL_MS) return { allowed: true };
  return { allowed: false, retryAfterSeconds: Math.ceil((READ_INTERVAL_MS - elapsed) / 1000) };
}

// ---------------------------------------------------------------------------
// Droits réellement accordés. Sur l'écran de Google, chaque droit a sa case :
// la personne peut n'en cocher qu'un. On lit donc le champ `scope` de la
// réponse de Google (noms séparés par des espaces), on ne suppose rien.
//   events = false       -> pas de lien (erreur events_scope_refused) ;
//   calendarList = false -> agenda principal seul.
// ---------------------------------------------------------------------------

export function readGrantedScopes(scopeField) {
  const present = new Set(typeof scopeField === "string" ? scopeField.split(/\s+/) : []);
  const granted = REQUESTED_SCOPES.filter((scope) => present.has(scope));
  return { granted, events: present.has(SCOPE_EVENTS), calendarList: present.has(SCOPE_LIST) };
}

// ---------------------------------------------------------------------------
// Dates et fuseaux
// ---------------------------------------------------------------------------

const DAY_MS = 24 * HOUR_MS;
const LOCAL_DATE = /^(\d{4})-(\d\d)-(\d\d)$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

// Date et heure locales d'un instant : { date: "AAAA-MM-JJ", time: "HH:MM" }.
function localParts(timeZone, ms) {
  const parts = Object.fromEntries(formatterFor(timeZone).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || !TIME_ZONE.test(timeZone)) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

const utcDay = (localDate) => {
  const [, y, m, d] = localDate.match(LOCAL_DATE).map(Number);
  return Date.UTC(y, m - 1, d);
};
const dayText = (ms) => new Date(ms).toISOString().slice(0, 10);

export function isValidLocalDate(localDate) {
  return typeof localDate === "string" && LOCAL_DATE.test(localDate) && dayText(utcDay(localDate)) === localDate;
}

export const addDays = (localDate, days) => dayText(utcDay(localDate) + days * DAY_MS);
export const localDateIn = (timeZone, now) => localParts(timeZone, now.getTime()).date;

// Le jour demandé doit être hier, aujourd'hui ou demain DANS LE FUSEAU DEMANDÉ
// (l'horloge du téléphone peut être un peu fausse ; pas plus). Fuseau inconnu :
// même refus, le contrat n'a qu'une erreur.
export function dateProblem(request, now) {
  const { localDate, timeZone } = request ?? {};
  if (!isValidTimeZone(timeZone) || !isValidLocalDate(localDate)) return "bad_date";
  const distance = Math.round((utcDay(localDate) - utcDay(localDateIn(timeZone, now))) / DAY_MS);
  return Math.abs(distance) > 1 ? "bad_date" : null;
}

// Premier instant d'un jour local. Cherché, pas calculé : les jours de
// changement d'heure durent 23 h ou 25 h, et dans certains pays minuit
// n'existe pas ce jour-là (on passe de 23:59 à 01:00).
export function startOfLocalDay(localDate, timeZone) {
  const reached = (minute) => localParts(timeZone, minute * 60000).date >= localDate;
  let before = utcDay(localDate) / 60000 - 15 * 60; // aucun fuseau n'a plus de 14 h d'avance
  let after = utcDay(localDate) / 60000 + 13 * 60;  // ni plus de 12 h de retard
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (reached(middle)) after = middle;
    else before = middle;
  }
  return new Date(after * 60000);
}

// Fenêtre demandée à Google : le jour demandé et le lendemain, en entier.
export function dayWindow(localDate, timeZone) {
  return {
    timeMin: startOfLocalDay(localDate, timeZone).toISOString(),
    timeMax: startOfLocalDay(addDays(localDate, 2), timeZone).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Titres : une seule ligne de texte simple, 200 caractères au plus.
// ---------------------------------------------------------------------------

export const TITLE_MAX = 200;
export const UNTITLED = "(Sans titre)";
// Caractères invisibles qui changent le sens de lecture (titre trompeur).
const DIRECTION_MARKS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

export function cleanTitle(value, max = TITLE_MAX) {
  if (typeof value !== "string") return UNTITLED;
  let text = value.slice(0, 4000).replace(DIRECTION_MARKS, "").replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  // Coupe par caractère entier (un émoji ne doit pas être coupé en deux).
  const characters = Array.from(text);
  if (characters.length > max) text = characters.slice(0, max).join("").trim();
  if (typeof text.toWellFormed === "function") text = text.toWellFormed();
  return text === "" ? UNTITLED : text;
}

// ---------------------------------------------------------------------------
// Événements : ce que Google renvoie -> ce que l'app reçoit.
//   Laissés de côté : « toute la journée » (start.date), annulés, refusés par
//   la personne elle-même, 24 h ou plus, hors du jour demandé et du lendemain,
//   et les types de EXCLUDED_EVENT_TYPES.
//   Un événement est rangé au jour local de son DÉBUT ; celui qui a commencé
//   la veille et dure encore à minuit n'est pas listé.
//   Ne sortent que : id, agenda, heures locales « HH:MM », titre nettoyé.
// ---------------------------------------------------------------------------

// Types d'événements laissés de côté (champ `eventType` de chaque événement).
// TOUT le choix est ici : pour écarter un autre type, ajouter son nom ; pour
// tout garder, vider la liste. Types connus de Google le 17 novembre 2026 :
// default, birthday, focusTime, fromGmail, outOfOffice, workingLocation
// (developers.google.com/workspace/calendar/api/v3/reference/events).
// « workingLocation » : le lieu de travail du jour (« Bureau », « Télétravail »),
// qui n'est pas un rendez-vous.
// On filtre ici plutôt qu'avec le paramètre `eventTypes` de events.list : ce
// paramètre est une liste de types À RENVOYER (« Event types to return »,
// .../reference/events/list), sans moyen de dire « tout sauf ». S'y fier
// ferait disparaître sans bruit tout type que Google ajouterait plus tard.
export const EXCLUDED_EVENT_TYPES = ["workingLocation"];

const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const instant = (value) => (typeof value === "string" && RFC3339.test(value) ? Date.parse(value) : Number.NaN);

function readEvent(item, calendarId, days, timeZone) {
  if (!item || typeof item !== "object") return "invalid";
  if (item.status === "cancelled") return "cancelled";
  if (typeof item.id !== "string" || item.id === "" || item.id.length > 1024) return "invalid";
  if (EXCLUDED_EVENT_TYPES.includes(item.eventType)) return "excludedType";
  if (typeof item.start?.date === "string" && item.start.dateTime === undefined) return "allDay";
  const startMs = instant(item.start?.dateTime);
  const endMs = instant(item.end?.dateTime);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "invalid";
  const declined = Array.isArray(item.attendees)
    && item.attendees.some((a) => a && a.self === true && a.responseStatus === "declined");
  if (declined) return "declined";
  const start = localParts(timeZone, startMs);
  if (!(start.date in days)) return "outside";
  if (endMs - startMs >= DAY_MS) return "tooLong";
  const lastMs = Math.max(startMs, endMs);
  return {
    day: start.date, startMs, endMs: lastMs,
    event: { id: item.id, calendarId, start: start.time, end: localParts(timeZone, lastMs).time, title: cleanTitle(item.summary) },
  };
}

// calendars : [{ calendarId, items: [événements bruts de Google] }].
// Retourne { days: { [localDate]: [...], [lendemain]: [...] }, skipped }.
// `skipped` ne contient que des nombres : il peut aller dans les journaux.
export function dayEvents(calendars, { localDate, timeZone }) {
  const kept = { [localDate]: [], [addDays(localDate, 1)]: [] };
  const skipped = { allDay: 0, cancelled: 0, declined: 0, excludedType: 0, outside: 0, tooLong: 0, invalid: 0 };
  for (const entry of Array.isArray(calendars) ? calendars : []) {
    if (!entry || typeof entry.calendarId !== "string" || !Array.isArray(entry.items)) continue;
    for (const item of entry.items) {
      const result = readEvent(item, entry.calendarId, kept, timeZone);
      if (typeof result === "string") skipped[result] += 1;
      else kept[result.day].push(result);
    }
  }
  const order = (a, b) => a.startMs - b.startMs || a.endMs - b.endMs
    || (a.event.title < b.event.title ? -1 : a.event.title > b.event.title ? 1 : 0)
    || (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0);
  const days = Object.fromEntries(Object.entries(kept).map(([day, list]) => [day, list.sort(order).map((r) => r.event)]));
  return { days, skipped };
}

// ---------------------------------------------------------------------------
// Agendas
//   L'agenda principal porte toujours l'identifiant « primary » (Google
//   l'accepte à la place de l'identifiant réel, qui est l'adresse e-mail du
//   compte) et un libellé fixe : l'adresse n'est ni rangée, ni renvoyée.
// ---------------------------------------------------------------------------

export const PRIMARY_ID = "primary";
export const PRIMARY_LABEL = "Agenda principal";
// Même limite que la contrainte calendar_connections_sizes.
export const MAX_SELECTED_CALENDARS = 50;
const primaryCalendar = () => ({ id: PRIMARY_ID, summary: PRIMARY_LABEL, primary: true });

// items : liste brute de Google. calendarList : le droit « liste des agendas »
// a-t-il été accordé ? Sinon, l'agenda principal seul.
export function normalizeCalendars(items, { calendarList } = {}) {
  if (calendarList !== true) return [primaryCalendar()];
  if (!Array.isArray(items)) return [];
  let primary = null;
  const others = new Map();
  for (const item of items) {
    if (!item || typeof item !== "object" || item.deleted === true) continue;
    if (typeof item.id !== "string" || item.id === "" || item.id.length > 256) continue;
    if (item.primary === true) {
      primary ??= primaryCalendar();
      continue;
    }
    if (item.id === PRIMARY_ID || others.has(item.id)) continue;
    const label = typeof item.summaryOverride === "string" && item.summaryOverride.trim() !== "" ? item.summaryOverride : item.summary;
    others.set(item.id, { id: item.id, summary: cleanTitle(label, 100), primary: false });
  }
  const sorted = [...others.values()].sort((a, b) => a.summary.localeCompare(b.summary, "fr") || (a.id < b.id ? -1 : 1));
  return [...(primary ? [primary] : []), ...sorted].slice(0, MAX_SELECTED_CALENDARS);
}

// Après une liaison. previous : le choix déjà rangé (reconnexion), sinon null.
// Premier lien : l'agenda principal seul. Reconnexion : le choix est gardé
// pour les agendas qui existent encore.
export function selectionAfterLink({ calendars, previous }) {
  if (Array.isArray(previous)) return calendars.filter((c) => previous.includes(c.id)).map((c) => c.id);
  return calendars.filter((c) => c.primary).map((c) => c.id);
}

// Choix envoyé par l'app (action « calendars »). Identifiants inconnus ignorés.
export function cleanSelection(requested, calendars) {
  if (!Array.isArray(requested) || requested.length > 200 || !requested.every((id) => typeof id === "string")) return { error: "bad_calendars" };
  const wanted = new Set(requested);
  return { selected: calendars.filter((c) => wanted.has(c.id)).map((c) => c.id).slice(0, MAX_SELECTED_CALENDARS) };
}

// Retire du choix rangé les agendas qui n'existent plus (supprimés chez
// Google, ou introuvables pendant une lecture). `removed` : combien.
export function pruneSelection(selected, calendars) {
  const list = Array.isArray(selected) ? selected : [];
  const wanted = new Set(list.filter((id) => typeof id === "string"));
  const kept = calendars.filter((c) => wanted.has(c.id)).map((c) => c.id);
  return { selected: kept, removed: list.length - kept.length };
}

export function calendarsWithSelection(calendars, selected) {
  const chosen = new Set(selected);
  return calendars.map((c) => ({ id: c.id, summary: c.summary, primary: c.primary, selected: chosen.has(c.id) }));
}

// ---------------------------------------------------------------------------
// Journaux : une ligne JSON qui ne peut contenir ni titre, ni adresse, ni
// jeton. Seuls les champs listés ici sortent, et seulement si leur valeur a la
// forme attendue ; sinon « [retiré] ». Tout autre champ est ignoré.
// ---------------------------------------------------------------------------

const REMOVED = "[retiré]";
const count = (v) => Number.isInteger(v) && v >= 0 && v <= 1e9;
const word = (v) => typeof v === "string" && /^[a-z_]{1,40}$/.test(v);
const LOG_FIELDS = {
  action: (v) => ACTIONS.includes(v),
  userId: (v) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v),
  outcome: word,
  kind: word,
  httpStatus: (v) => Number.isInteger(v) && v >= 100 && v <= 599,
  reason: (v) => typeof v === "string" && /^[A-Za-z_]{1,40}$/.test(v),
  calendars: count, events: count, skipped: count, removed: count, ms: count, retryAfter: count,
  keyVersion: (v) => Number.isInteger(v) && v >= 1 && v <= 32767,
  revoked: (v) => typeof v === "boolean",
};

export function logLine(event, fields) {
  const line = { event: typeof event === "string" && /^agenda_[a-z_]{1,40}$/.test(event) ? event : REMOVED };
  for (const [name, accepts] of Object.entries(LOG_FIELDS)) {
    const value = fields?.[name];
    if (value === undefined || value === null) continue;
    line[name] = accepts(value) ? value : REMOVED;
  }
  return JSON.stringify(line);
}

// ---------------------------------------------------------------------------
// Délier. La ligne du compte et ses state sont effacés DANS TOUS LES CAS :
// Google qui refuse, qui tombe en panne ou qui ne répond pas, jeton
// indéchiffrable, ligne illisible. La révocation chez Google est tentée
// d'abord (une seule fois, avec le délai du fournisseur), sans jamais bloquer
// la suite.
//   revoked = true  : Google a confirmé, ou il n'y avait rien à révoquer ;
//   revoked = false : le jeton reste peut-être valable chez Google jusqu'à
//                     son expiration (l'app peut le dire à la personne).
// Lève « unlink_failed » si la base refuse d'effacer : l'appelant ne doit
// alors jamais répondre « délié ».
// ---------------------------------------------------------------------------

export async function unlinkFlow({ userId, loadConnection, decrypt, revoke, deleteConnection, deleteStates, log }) {
  const note = (outcome, err) => {
    try {
      log(logLine("agenda_unlink", { action: "unlink", userId, outcome, kind: err?.kind ?? err?.code }));
    } catch {
      // Un journal en panne ne doit rien empêcher.
    }
  };

  let revoked = false;
  try {
    const row = await loadConnection(userId);
    if (!row || typeof row.refresh_token_enc !== "string" || row.refresh_token_enc === "") {
      revoked = true; // rien à révoquer
    } else {
      revoked = (await revoke(await decrypt(row))) === true;
      if (!revoked) note("revoke_refused");
    }
  } catch (err) {
    revoked = false;
    note("revoke_failed", err);
  }

  let failed = false;
  for (const erase of [deleteConnection, deleteStates]) {
    try {
      await erase(userId);
    } catch (err) {
      failed = true;
      note("delete_failed", err);
    }
  }
  if (failed) throw new Error("agenda : unlink_failed");
  return { linked: false, revoked };
}
