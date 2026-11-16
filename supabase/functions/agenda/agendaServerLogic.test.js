import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  EXCLUDED_EVENT_TYPES, LINKS_PER_HOUR, MAX_SELECTED_CALENDARS, PRIMARY_ID, PRIMARY_LABEL, READ_INTERVAL_MS, SCOPE_EVENTS, SCOPE_LIST,
  STATE_TTL_MINUTES, TITLE_MAX, UNTITLED,
  addDays, calendarsWithSelection, checkClaimedState, cleanSelection, cleanTitle, dateProblem, dayEvents, dayWindow,
  hashState, isPlausibleState, linkAllowed, localDateIn, logLine, newState, normalizeCalendars, pruneSelection,
  readAllowed, readGrantedScopes, selectionAfterLink, startOfLocalDay, unlinkFlow,
} from "./agendaServerLogic.js";
import { SCOPE_EVENTS as BENCH_SCOPE_EVENTS, SCOPE_LIST as BENCH_SCOPE_LIST } from "../../../scripts/bench/fakeGoogle.js";

// Règles pures de la fonction « agenda » : ni réseau, ni Supabase. Les jetons,
// titres et adresses de ce fichier sont inventés.
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const at = (iso) => new Date(iso);
const read = (path) => import("node:fs").then((fs) => fs.readFileSync(new URL(path, import.meta.url), "utf8"));

// --- State ------------------------------------------------------------------

test("state: 32 random bytes in base64url, never twice the same", () => {
  const seen = new Set(Array.from({ length: 200 }, () => newState()));
  assert.equal(seen.size, 200);
  for (const state of seen) assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(isPlausibleState([...seen][0]));
});

test("state: only a well-formed value is even looked up", () => {
  for (const bad of ["", "abc", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}+`, `${"a".repeat(42)} `, null, undefined, 12, ["a"], { length: 43 }]) {
    assert.equal(isPlausibleState(bad), false, String(bad));
  }
});

test("state: its fingerprint is SHA-256 in lowercase hexadecimal, as the database requires", async () => {
  const state = "etat-invente-pour-le-test-0123456789ABCDEFG";
  const hash = await hashState(state);
  assert.equal(hash, createHash("sha256").update(state).digest("hex"));
  assert.match(hash, /^[0-9a-f]{64}$/);
  // Même expression que la contrainte calendar_oauth_states_hash (migration 0008).
  const constraint = (await read("../../migrations/0008_calendar.sql")).match(/state_hash ~ '([^']+)'/)[1];
  assert.match(hash, new RegExp(constraint));
  assert.match(await hashState(newState()), new RegExp(constraint));
  assert.notEqual(await hashState(`${state}x`), hash);
});

test("state: lives as long as the database default says (10 minutes)", async () => {
  const sql = await read("../../migrations/0008_calendar.sql");
  assert.ok(sql.includes(`default (now() + interval '${STATE_TTL_MINUTES} minutes')`));
  assert.equal(STATE_TTL_MINUTES, 10);
});

test("state: accepted once, for the right account, before it expires", () => {
  const now = at("2026-11-16T10:00:00Z");
  const row = { user_id: USER_A, provider: "google", created_at: "2026-11-16T09:55:00Z", expires_at: "2026-11-16T10:05:00Z" };
  assert.equal(checkClaimedState(row, { userId: USER_A, now }), null);
  // Rien réservé : inconnu, ou déjà utilisé (la réservation en base est faite une seule fois).
  assert.equal(checkClaimedState(null, { userId: USER_A, now }), "bad_state");
  assert.equal(checkClaimedState(undefined, { userId: USER_A, now }), "bad_state");
  assert.equal(checkClaimedState(row, { userId: USER_B, now }), "bad_state");
  assert.equal(checkClaimedState({ ...row, provider: "autre" }, { userId: USER_A, now }), "bad_state");
  assert.equal(checkClaimedState(row, { userId: USER_A, now: at("2026-11-16T10:05:00Z") }), "state_expired");
  assert.equal(checkClaimedState(row, { userId: USER_A, now: at("2026-11-16T10:04:59.999Z") }), null);
  assert.equal(checkClaimedState({ ...row, expires_at: "illisible" }, { userId: USER_A, now }), "state_expired");
  // Un autre compte ET expiré : « mauvais state », sans rien dire de plus.
  assert.equal(checkClaimedState(row, { userId: USER_B, now: at("2026-11-16T11:00:00Z") }), "bad_state");
});

// --- Limites ----------------------------------------------------------------

test("limit: at most 5 links per hour and per account", () => {
  const now = at("2026-11-16T10:00:00Z");
  assert.equal(LINKS_PER_HOUR, 5);
  const minutesAgo = (m) => new Date(now.getTime() - m * 60000).toISOString();
  assert.deepEqual(linkAllowed([], now), { allowed: true });
  assert.deepEqual(linkAllowed([minutesAgo(1), minutesAgo(2), minutesAgo(3), minutesAgo(4)], now), { allowed: true });
  // 5 dans l'heure : refus, et on sait quand réessayer (quand la plus ancienne sort de l'heure).
  assert.deepEqual(linkAllowed([minutesAgo(1), minutesAgo(2), minutesAgo(3), minutesAgo(4), minutesAgo(50)], now),
    { allowed: false, retryAfterSeconds: 600 });
  // Les liaisons de plus d'une heure ne comptent plus.
  assert.deepEqual(linkAllowed([minutesAgo(1), minutesAgo(2), minutesAgo(3), minutesAgo(4), minutesAgo(60), minutesAgo(90)], now), { allowed: true });
  // 7 dans l'heure : on attend que la 5e plus récente sorte.
  assert.deepEqual(linkAllowed([1, 2, 3, 4, 10, 20, 30].map(minutesAgo), now), { allowed: false, retryAfterSeconds: 50 * 60 });
  // Dates illisibles ignorées, objets Date acceptés.
  assert.deepEqual(linkAllowed(["illisible", null, new Date(now.getTime() - 1000)], now), { allowed: true });
  assert.deepEqual(linkAllowed(null, now), { allowed: true });
});

test("limit: at most one read per minute and per account", () => {
  const now = at("2026-11-16T10:00:00Z");
  assert.equal(READ_INTERVAL_MS, 60000);
  assert.deepEqual(readAllowed(null, now), { allowed: true });
  assert.deepEqual(readAllowed(undefined, now), { allowed: true });
  assert.deepEqual(readAllowed("2026-11-16T09:59:00Z", now), { allowed: true });
  assert.deepEqual(readAllowed("2026-11-16T09:58:00Z", now), { allowed: true });
  assert.deepEqual(readAllowed("2026-11-16T09:59:00.001Z", now), { allowed: false, retryAfterSeconds: 1 });
  assert.deepEqual(readAllowed("2026-11-16T09:59:30Z", now), { allowed: false, retryAfterSeconds: 30 });
  assert.deepEqual(readAllowed(at("2026-11-16T09:59:59Z"), now), { allowed: false, retryAfterSeconds: 59 });
  // Horloge de la base en avance : jamais plus d'une minute d'attente.
  assert.deepEqual(readAllowed("2026-11-16T10:30:00Z", now), { allowed: false, retryAfterSeconds: 60 });
  assert.deepEqual(readAllowed("illisible", now), { allowed: true });
});

// --- Droits réellement accordés ----------------------------------------------

test("scopes: the same two rights as the bench's fake Google", () => {
  assert.equal(SCOPE_EVENTS, BENCH_SCOPE_EVENTS);
  assert.equal(SCOPE_LIST, BENCH_SCOPE_LIST);
});

test("scopes: what was really granted is read from Google's answer, not assumed", () => {
  assert.deepEqual(readGrantedScopes(`${SCOPE_LIST} ${SCOPE_EVENTS}`), { granted: [SCOPE_LIST, SCOPE_EVENTS], events: true, calendarList: true });
  assert.deepEqual(readGrantedScopes(`${SCOPE_EVENTS}  ${SCOPE_LIST}\n`), { granted: [SCOPE_LIST, SCOPE_EVENTS], events: true, calendarList: true });
  // Refus partiel : « liste des agendas » décochée -> agenda principal seul.
  assert.deepEqual(readGrantedScopes(SCOPE_EVENTS), { granted: [SCOPE_EVENTS], events: true, calendarList: false });
  // Refus partiel : « événements » décochée -> pas de lien (events = false).
  assert.deepEqual(readGrantedScopes(SCOPE_LIST), { granted: [SCOPE_LIST], events: false, calendarList: true });
  // Droits en plus (jamais demandés) : ignorés, ni gardés ni comptés.
  assert.deepEqual(readGrantedScopes(`openid ${SCOPE_EVENTS} https://www.googleapis.com/auth/calendar`),
    { granted: [SCOPE_EVENTS], events: true, calendarList: false });
  // Presque le bon droit : refusé (comparaison exacte, casse comprise).
  for (const near of [SCOPE_EVENTS.toUpperCase(), `${SCOPE_EVENTS}x`, SCOPE_EVENTS.replace(".readonly", ""), `${SCOPE_EVENTS},${SCOPE_LIST}`]) {
    assert.equal(readGrantedScopes(near).events, false, near);
  }
  for (const empty of ["", "   ", null, undefined, 12, [SCOPE_EVENTS], { scope: SCOPE_EVENTS }]) {
    assert.deepEqual(readGrantedScopes(empty), { granted: [], events: false, calendarList: false });
  }
});

// --- Dates et fuseaux ----------------------------------------------------------

test("dates: the local day of a time zone, and day arithmetic", () => {
  assert.equal(localDateIn("Europe/Paris", at("2026-11-16T22:59:00Z")), "2026-11-16");
  assert.equal(localDateIn("Europe/Paris", at("2026-11-16T23:00:00Z")), "2026-11-17");
  assert.equal(localDateIn("Pacific/Auckland", at("2026-11-16T11:30:00Z")), "2026-11-17");
  assert.equal(localDateIn("America/New_York", at("2026-11-16T04:30:00Z")), "2026-11-15");
  assert.equal(addDays("2026-11-16", 1), "2026-11-17");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(addDays("2026-03-28", 2), "2026-03-30");
});

test("dates: only yesterday, today or tomorrow of the caller's time zone are accepted", () => {
  const now = at("2026-11-16T10:00:00Z");
  const ask = (localDate, timeZone = "Europe/Paris", when = now) => dateProblem({ localDate, timeZone }, when);
  for (const ok of ["2026-11-15", "2026-11-16", "2026-11-17"]) assert.equal(ask(ok), null, ok);
  for (const bad of ["2026-11-14", "2026-11-18", "2025-11-16", "2027-11-16", "2026-02-30", "2026-13-01", "2026-11-1",
    "16/11/2026", "2026-11-16T00:00:00Z", "", null, undefined, 20261116, ["2026-11-16"]]) {
    assert.equal(ask(bad), "bad_date", String(bad));
  }
  // Fuseau inconnu ou absent : même refus (le contrat n'a qu'une erreur).
  for (const zone of ["Mars/Phobos", "", null, undefined, 12, "Europe/Paris; drop", "x".repeat(200)]) {
    assert.equal(dateProblem({ localDate: "2026-11-16", timeZone: zone }, now), "bad_date", String(zone));
  }
  for (const noRequest of [null, undefined, {}, "2026-11-16"]) assert.equal(dateProblem(noRequest, now), "bad_date");
  // Le « jour du serveur » est celui du fuseau demandé, pas celui d'UTC.
  const late = at("2026-11-16T23:30:00Z"); // 00:30 le 17 à Paris, 18:30 le 16 à New York
  assert.equal(ask("2026-11-18", "Europe/Paris", late), null);
  assert.equal(ask("2026-11-15", "Europe/Paris", late), "bad_date");
  assert.equal(ask("2026-11-15", "America/New_York", late), null);
  assert.equal(ask("2026-11-18", "America/New_York", late), "bad_date");
});

test("dates: a local day starts at the right instant, clock changes included", () => {
  const start = (d, z) => startOfLocalDay(d, z).toISOString();
  assert.equal(start("2026-11-16", "Europe/Paris"), "2026-11-15T23:00:00.000Z");
  assert.equal(start("2026-07-14", "Europe/Paris"), "2026-07-13T22:00:00.000Z");
  // Passage à l'heure d'été (29 mars 2026, journée de 23 h) et d'hiver (25 octobre, 25 h).
  assert.equal(start("2026-03-29", "Europe/Paris"), "2026-03-28T23:00:00.000Z");
  assert.equal(start("2026-03-30", "Europe/Paris"), "2026-03-29T22:00:00.000Z");
  assert.equal(start("2026-10-25", "Europe/Paris"), "2026-10-24T22:00:00.000Z");
  assert.equal(start("2026-10-26", "Europe/Paris"), "2026-10-25T23:00:00.000Z");
  // Minuit n'existe pas ce jour-là (Le Caire passe de 23:59 à 01:00) : premier instant du jour.
  assert.equal(start("2026-04-24", "Africa/Cairo"), "2026-04-23T22:00:00.000Z");
  assert.equal(start("2026-03-29", "Asia/Beirut"), "2026-03-28T22:00:00.000Z");
  // 23:00 à 23:59 joué deux fois la veille (Santiago) : le jour commence après la répétition.
  assert.equal(start("2026-04-05", "America/Santiago"), "2026-04-05T04:00:00.000Z");
  assert.equal(start("2026-11-17", "Pacific/Auckland"), "2026-11-16T11:00:00.000Z");
  assert.equal(start("2026-11-16", "UTC"), "2026-11-16T00:00:00.000Z");
});

test("dates: the window sent to Google covers the asked day and the next one, no more", () => {
  assert.deepEqual(dayWindow("2026-11-16", "Europe/Paris"), { timeMin: "2026-11-15T23:00:00.000Z", timeMax: "2026-11-17T23:00:00.000Z" });
  // 28 et 29 mars 2026 : 24 h + 23 h = 47 h.
  const spring = dayWindow("2026-03-28", "Europe/Paris");
  assert.deepEqual(spring, { timeMin: "2026-03-27T23:00:00.000Z", timeMax: "2026-03-29T22:00:00.000Z" });
  assert.equal((Date.parse(spring.timeMax) - Date.parse(spring.timeMin)) / 3600000, 47);
  // 24 et 25 octobre 2026 : 24 h + 25 h = 49 h.
  const autumn = dayWindow("2026-10-24", "Europe/Paris");
  assert.equal((Date.parse(autumn.timeMax) - Date.parse(autumn.timeMin)) / 3600000, 49);
});

// --- Titres -------------------------------------------------------------------

test("titles: one line, no control characters, 200 characters at most", () => {
  assert.equal(TITLE_MAX, 200);
  assert.equal(cleanTitle("Dentiste"), "Dentiste");
  assert.equal(cleanTitle("  Réunion \n\r\n d'équipe\t(salle B)  "), "Réunion d'équipe (salle B)");
  assert.equal(cleanTitle("Ligne 1 Ligne 2 Ligne 3\u0085fin"), "Ligne 1 Ligne 2 Ligne 3 fin");
  assert.equal(cleanTitle("a\u0000b\u0007c\u001bd\u007fe\u009ff"), "a b c d e f");
  // Caractères qui inversent le sens de lecture : retirés (pas de titre trompeur).
  assert.equal(cleanTitle("Paie‮gnp.exe‬ ⁦x⁩ ‎ok‏"), "Paiegnp.exe x ok");
  assert.equal(cleanTitle("x".repeat(300)).length, 200);
  // Coupe sans casser un caractère en deux (un émoji compte pour un).
  const emojis = cleanTitle("🎉".repeat(250));
  assert.equal([...emojis].length, 200);
  assert.equal(emojis, "🎉".repeat(200));
  assert.equal(cleanTitle("👩‍👩‍👧 Famille"), "👩‍👩‍👧 Famille", "les émojis composés restent entiers");
  for (const empty of ["", "   ", "\n\t", null, undefined, 12, {}, ["titre"]]) assert.equal(cleanTitle(empty), UNTITLED);
  assert.equal(UNTITLED, "(Sans titre)");
  // Le titre reste un simple texte : rien n'est interprété.
  assert.equal(cleanTitle("<b>gras</b> & \"co\""), "<b>gras</b> & \"co\"");
});

// --- Événements : filtre, heures locales, tri -----------------------------------

const timed = (id, start, end, more = {}) => ({ id, status: "confirmed", summary: `Titre ${id}`, start: { dateTime: start }, end: { dateTime: end }, ...more });

test("events: local times, day by day, sorted by start", () => {
  const { days, skipped } = dayEvents([
    { calendarId: PRIMARY_ID, items: [
      timed("b", "2026-11-16T14:00:00+01:00", "2026-11-16T15:30:00+01:00"),
      timed("a", "2026-11-16T09:00:00+01:00", "2026-11-16T09:30:00+01:00"),
      timed("d", "2026-11-17T08:15:00+01:00", "2026-11-17T09:00:00+01:00"),
    ] },
    { calendarId: "sport-invente", items: [
      // Même instant écrit dans un autre fuseau : 09:00 à New York = 15:00 à Paris.
      timed("c", "2026-11-16T09:00:00-05:00", "2026-11-16T10:00:00-05:00"),
      timed("z", "2026-11-16T08:00:00Z", "2026-11-16T08:30:00Z"),
    ] },
  ], { localDate: "2026-11-16", timeZone: "Europe/Paris" });
  assert.deepEqual(days, {
    "2026-11-16": [
      { id: "a", calendarId: PRIMARY_ID, start: "09:00", end: "09:30", title: "Titre a" },
      { id: "z", calendarId: "sport-invente", start: "09:00", end: "09:30", title: "Titre z" },
      { id: "b", calendarId: PRIMARY_ID, start: "14:00", end: "15:30", title: "Titre b" },
      { id: "c", calendarId: "sport-invente", start: "15:00", end: "16:00", title: "Titre c" },
    ],
    "2026-11-17": [{ id: "d", calendarId: PRIMARY_ID, start: "08:15", end: "09:00", title: "Titre d" }],
  });
  assert.deepEqual(skipped, { allDay: 0, cancelled: 0, declined: 0, excludedType: 0, outside: 0, tooLong: 0, invalid: 0 });
});

test("events: all-day, declined, cancelled and out-of-window events are left out", () => {
  const declined = (who) => [{ self: false, responseStatus: "accepted" }, { self: true, responseStatus: who }];
  const { days, skipped } = dayEvents([{ calendarId: PRIMARY_ID, items: [
    timed("garde", "2026-11-16T10:00:00+01:00", "2026-11-16T11:00:00+01:00"),
    { id: "journee", status: "confirmed", summary: "Anniversaire", start: { date: "2026-11-16" }, end: { date: "2026-11-17" } },
    { id: "plusieurs-jours", status: "confirmed", summary: "Vacances", start: { date: "2026-11-14" }, end: { date: "2026-11-20" } },
    timed("annule", "2026-11-16T12:00:00+01:00", "2026-11-16T13:00:00+01:00", { status: "cancelled" }),
    timed("refuse", "2026-11-16T13:00:00+01:00", "2026-11-16T14:00:00+01:00", { attendees: declined("declined") }),
    timed("accepte", "2026-11-16T15:00:00+01:00", "2026-11-16T16:00:00+01:00", { attendees: declined("accepted") }),
    timed("peut-etre", "2026-11-16T16:00:00+01:00", "2026-11-16T17:00:00+01:00", { attendees: declined("tentative") }),
    timed("sans-reponse", "2026-11-16T17:00:00+01:00", "2026-11-16T18:00:00+01:00", { attendees: declined("needsAction") }),
    // Refusé par quelqu'un d'autre : gardé.
    timed("autre-refuse", "2026-11-16T18:00:00+01:00", "2026-11-16T19:00:00+01:00", { attendees: [{ self: false, responseStatus: "declined" }, { self: true, responseStatus: "accepted" }] }),
    // Commencé la veille au soir, encore en cours à minuit : pas dans la liste du jour.
    timed("veille", "2026-11-15T23:00:00+01:00", "2026-11-16T01:00:00+01:00"),
    timed("apres-demain", "2026-11-18T00:00:00+01:00", "2026-11-18T01:00:00+01:00"),
    // 24 h ou plus avec des heures : traité comme « toute la journée ».
    timed("long", "2026-11-16T08:00:00+01:00", "2026-11-17T08:00:00+01:00"),
    timed("tentative", "2026-11-17T09:00:00+01:00", "2026-11-17T10:00:00+01:00", { status: "tentative" }),
  ] }], { localDate: "2026-11-16", timeZone: "Europe/Paris" });
  assert.deepEqual(days["2026-11-16"].map((e) => e.id), ["garde", "accepte", "peut-etre", "sans-reponse", "autre-refuse"]);
  assert.deepEqual(days["2026-11-17"].map((e) => e.id), ["tentative"]);
  assert.deepEqual(skipped, { allDay: 2, cancelled: 1, declined: 1, excludedType: 0, outside: 2, tooLong: 1, invalid: 0 });
});

test("events: midnight and clock-change days", () => {
  const { days } = dayEvents([{ calendarId: PRIMARY_ID, items: [
    // Samedi soir jusqu'après minuit : rangé au jour du début, fin « 00:30 ».
    timed("soiree", "2026-03-28T23:30:00+01:00", "2026-03-29T00:30:00+01:00"),
    timed("minuit", "2026-03-29T00:00:00+01:00", "2026-03-29T00:45:00+01:00"),
    // Dimanche 29 mars : 02:00 n'existe pas ; 01:30 (+01:00) puis 03:30 (+02:00).
    timed("avant", "2026-03-29T01:30:00+01:00", "2026-03-29T03:15:00+02:00"),
    timed("apres", "2026-03-29T03:30:00+02:00", "2026-03-29T04:00:00+02:00"),
    timed("fin-de-jour", "2026-03-29T23:59:00+02:00", "2026-03-30T00:00:00+02:00"),
    timed("lundi", "2026-03-30T00:00:00+02:00", "2026-03-30T01:00:00+02:00"),
  ] }], { localDate: "2026-03-28", timeZone: "Europe/Paris" });
  assert.deepEqual(days["2026-03-28"], [{ id: "soiree", calendarId: PRIMARY_ID, start: "23:30", end: "00:30", title: "Titre soiree" }]);
  assert.deepEqual(days["2026-03-29"].map((e) => [e.id, e.start, e.end]),
    [["minuit", "00:00", "00:45"], ["avant", "01:30", "03:15"], ["apres", "03:30", "04:00"], ["fin-de-jour", "23:59", "00:00"]]);
  // Nuit du 24 au 25 octobre : 02:30 existe deux fois (+02:00 puis +01:00), l'ordre réel est gardé.
  const autumn = dayEvents([{ calendarId: PRIMARY_ID, items: [
    timed("second", "2026-10-25T02:30:00+01:00", "2026-10-25T02:45:00+01:00"),
    timed("premier", "2026-10-25T02:30:00+02:00", "2026-10-25T02:45:00+02:00"),
  ] }], { localDate: "2026-10-25", timeZone: "Europe/Paris" });
  assert.deepEqual(autumn.days["2026-10-25"].map((e) => [e.id, e.start]), [["premier", "02:30"], ["second", "02:30"]]);
});

test("events: working-location events are left out, every other type is kept, even one Google would add later", () => {
  // Le choix tient dans UNE constante.
  assert.deepEqual(EXCLUDED_EVENT_TYPES, ["workingLocation"]);
  const at = (hour) => ({ start: { dateTime: `2026-11-16T${hour}:00:00+01:00` }, end: { dateTime: `2026-11-16T${hour}:30:00+01:00` } });
  const { days, skipped } = dayEvents([{ calendarId: PRIMARY_ID, items: [
    { id: "lieu", eventType: "workingLocation", summary: "Bureau", ...at("09") },
    { id: "lieu-journee", eventType: "workingLocation", summary: "Télétravail", start: { date: "2026-11-16" }, end: { date: "2026-11-17" } },
    { id: "normal", eventType: "default", summary: "Dentiste", ...at("10") },
    { id: "sans-type", summary: "Café", ...at("11") },
    { id: "concentration", eventType: "focusTime", summary: "Dossier", ...at("12") },
    { id: "absence", eventType: "outOfOffice", summary: "Absent", ...at("13") },
    { id: "courriel", eventType: "fromGmail", summary: "Train", ...at("14") },
    { id: "futur", eventType: "typeAjoutePlusTard", summary: "Autre", ...at("15") },
    { id: "type-illisible", eventType: 12, summary: "Encore un", ...at("16") },
  ] }], { localDate: "2026-11-16", timeZone: "Europe/Paris" });
  assert.deepEqual(days["2026-11-16"].map((e) => e.id), ["normal", "sans-type", "concentration", "absence", "courriel", "futur", "type-illisible"]);
  assert.deepEqual(skipped, { allDay: 0, cancelled: 0, declined: 0, excludedType: 2, outside: 0, tooLong: 0, invalid: 0 });
  // Le type ne sort jamais vers l'app.
  assert.deepEqual(Object.keys(days["2026-11-16"][0]).sort(), ["calendarId", "end", "id", "start", "title"]);
});

test("events: unreadable items are skipped and counted, titles are cleaned, nothing else leaks out", () => {
  const { days, skipped } = dayEvents([{ calendarId: PRIMARY_ID, items: [
    null, "texte", 12, {},
    { id: "sans-debut", status: "confirmed", end: { dateTime: "2026-11-16T10:00:00+01:00" } },
    timed("date-illisible", "demain matin", "2026-11-16T10:00:00+01:00"),
    timed("fin-illisible", "2026-11-16T10:00:00+01:00", "plus tard"),
    timed("", "2026-11-16T10:00:00+01:00", "2026-11-16T11:00:00+01:00"),
    timed("x".repeat(1025), "2026-11-16T10:00:00+01:00", "2026-11-16T11:00:00+01:00"),
    timed(42, "2026-11-16T10:00:00+01:00", "2026-11-16T11:00:00+01:00"),
    // Fin avant le début : gardé, la fin est ramenée au début.
    timed("a-l-envers", "2026-11-16T12:00:00+01:00", "2026-11-16T11:00:00+01:00"),
    { ...timed("riche", "2026-11-16T09:00:00+01:00", "2026-11-16T10:00:00+01:00"),
      summary: "Point\nhebdo", description: "Détails privés", location: "12 rue Inventée",
      attendees: [{ self: true, responseStatus: "accepted", email: "personne@example.test" }],
      organizer: { email: "chef@example.test" }, hangoutLink: "https://meet.example.test/abc" },
    { ...timed("sans-titre", "2026-11-16T13:00:00+01:00", "2026-11-16T14:00:00+01:00"), summary: undefined },
  ] }, { calendarId: "liste-illisible", items: "pas une liste" }, null], { localDate: "2026-11-16", timeZone: "Europe/Paris" });
  assert.deepEqual(days["2026-11-16"], [
    { id: "riche", calendarId: PRIMARY_ID, start: "09:00", end: "10:00", title: "Point hebdo" },
    { id: "a-l-envers", calendarId: PRIMARY_ID, start: "12:00", end: "12:00", title: "Titre a-l-envers" },
    { id: "sans-titre", calendarId: PRIMARY_ID, start: "13:00", end: "14:00", title: UNTITLED },
  ]);
  assert.equal(skipped.invalid, 10);
  assert.ok(!JSON.stringify(days).includes("example.test"));
  assert.ok(!JSON.stringify(days).includes("Inventée"));
  assert.deepEqual(dayEvents([], { localDate: "2026-11-16", timeZone: "Europe/Paris" }).days, { "2026-11-16": [], "2026-11-17": [] });
  assert.deepEqual(dayEvents(null, { localDate: "2026-12-31", timeZone: "Europe/Paris" }).days, { "2026-12-31": [], "2027-01-01": [] });
});

// --- Agendas ------------------------------------------------------------------

const GOOGLE_LIST = [
  { id: "zumba-invente@group.calendar.example.test", summary: "Zumba", primary: false },
  { id: "moi@example.test", summary: "moi@example.test", primary: true },
  { id: "famille-invente@group.calendar.example.test", summary: "Famille (ancien nom)", summaryOverride: "  Famille\n", primary: false },
  { id: "efface@group.calendar.example.test", summary: "Effacé", deleted: true },
];

test("calendars: the main one is always « primary », never the account's e-mail address", () => {
  const calendars = normalizeCalendars(GOOGLE_LIST, { calendarList: true });
  assert.deepEqual(calendars, [
    { id: PRIMARY_ID, summary: PRIMARY_LABEL, primary: true },
    { id: "famille-invente@group.calendar.example.test", summary: "Famille", primary: false },
    { id: "zumba-invente@group.calendar.example.test", summary: "Zumba", primary: false },
  ]);
  assert.equal(PRIMARY_ID, "primary");
  assert.equal(PRIMARY_LABEL, "Agenda principal");
  assert.ok(!JSON.stringify(calendars).includes("moi@example.test"));
});

test("calendars: without the « list » right, only the main calendar, whatever is passed", () => {
  const only = [{ id: PRIMARY_ID, summary: PRIMARY_LABEL, primary: true }];
  assert.deepEqual(normalizeCalendars(GOOGLE_LIST, { calendarList: false }), only);
  assert.deepEqual(normalizeCalendars(null, { calendarList: false }), only);
  assert.deepEqual(normalizeCalendars(undefined, {}), only);
});

test("calendars: unreadable entries are skipped, the list is capped", () => {
  const messy = normalizeCalendars([null, 12, {}, { id: 7, summary: "x" }, { id: "", summary: "vide" }, { id: "y".repeat(300), summary: "trop long" },
    { id: "ok-invente", summary: "\n" }, { id: "ok-invente", summary: "Doublon" }, { id: PRIMARY_ID, summary: "Usurpateur", primary: false }], { calendarList: true });
  assert.deepEqual(messy, [{ id: "ok-invente", summary: UNTITLED, primary: false }]);
  assert.deepEqual(normalizeCalendars("pas une liste", { calendarList: true }), []);
  const many = normalizeCalendars(Array.from({ length: 80 }, (_, i) => ({ id: `cal-${String(i).padStart(2, "0")}`, summary: `Agenda ${String(i).padStart(2, "0")}` })), { calendarList: true });
  assert.equal(many.length, MAX_SELECTED_CALENDARS);
  assert.equal(MAX_SELECTED_CALENDARS, 50, "même limite que la contrainte calendar_connections_sizes");
});

test("calendars: first link picks the main calendar only; a reconnection keeps the choices that still exist", () => {
  const calendars = normalizeCalendars(GOOGLE_LIST, { calendarList: true });
  assert.deepEqual(selectionAfterLink({ calendars, previous: null }), [PRIMARY_ID]);
  assert.deepEqual(selectionAfterLink({ calendars, previous: undefined }), [PRIMARY_ID]);
  assert.deepEqual(selectionAfterLink({ calendars, previous: ["zumba-invente@group.calendar.example.test", PRIMARY_ID, "disparu-invente"] }),
    [PRIMARY_ID, "zumba-invente@group.calendar.example.test"]);
  // Tout a disparu : rien de choisi (comme la fausse fonction du banc), pas de retour forcé au principal.
  assert.deepEqual(selectionAfterLink({ calendars, previous: ["disparu-invente"] }), []);
  assert.deepEqual(selectionAfterLink({ calendars, previous: [] }), []);
  // « Liste » refusée à la reconnexion : seul le principal peut rester.
  const only = normalizeCalendars(null, { calendarList: false });
  assert.deepEqual(selectionAfterLink({ calendars: only, previous: ["zumba-invente@group.calendar.example.test", PRIMARY_ID] }), [PRIMARY_ID]);
  assert.deepEqual(selectionAfterLink({ calendars: [], previous: null }), []);
});

test("calendars: a choice sent by the app is checked, unknown ids are ignored", () => {
  const calendars = normalizeCalendars(GOOGLE_LIST, { calendarList: true });
  assert.deepEqual(cleanSelection(["zumba-invente@group.calendar.example.test", "inconnu", PRIMARY_ID, PRIMARY_ID], calendars),
    { selected: [PRIMARY_ID, "zumba-invente@group.calendar.example.test"] });
  assert.deepEqual(cleanSelection([], calendars), { selected: [] });
  assert.deepEqual(cleanSelection(["inconnu"], calendars), { selected: [] });
  for (const bad of [PRIMARY_ID, null, undefined, 12, { 0: PRIMARY_ID }, [PRIMARY_ID, 12], [null], [[PRIMARY_ID]], Array.from({ length: 201 }, () => PRIMARY_ID)]) {
    assert.deepEqual(cleanSelection(bad, calendars), { error: "bad_calendars" }, JSON.stringify(bad)?.slice(0, 40));
  }
});

test("calendars: ids of calendars that no longer exist are removed from the saved choice", () => {
  const calendars = normalizeCalendars(GOOGLE_LIST, { calendarList: true });
  assert.deepEqual(pruneSelection([PRIMARY_ID, "disparu-invente", "zumba-invente@group.calendar.example.test", "efface@group.calendar.example.test"], calendars),
    { selected: [PRIMARY_ID, "zumba-invente@group.calendar.example.test"], removed: 2 });
  assert.deepEqual(pruneSelection([PRIMARY_ID], calendars), { selected: [PRIMARY_ID], removed: 0 });
  assert.deepEqual(pruneSelection([], calendars), { selected: [], removed: 0 });
  assert.deepEqual(pruneSelection(null, calendars), { selected: [], removed: 0 });
  assert.deepEqual(pruneSelection([PRIMARY_ID, PRIMARY_ID, 12, null], calendars), { selected: [PRIMARY_ID], removed: 3 });
  // Un agenda que Google ne trouve plus pendant une lecture (404) : retiré de la même façon.
  assert.deepEqual(pruneSelection([PRIMARY_ID, "zumba-invente@group.calendar.example.test"], calendars.filter((c) => c.id !== "zumba-invente@group.calendar.example.test")),
    { selected: [PRIMARY_ID], removed: 1 });
});

test("calendars: the answer sent to the app follows the bench contract", () => {
  const calendars = normalizeCalendars(GOOGLE_LIST, { calendarList: true });
  assert.deepEqual(calendarsWithSelection(calendars, [PRIMARY_ID]), [
    { id: PRIMARY_ID, summary: PRIMARY_LABEL, primary: true, selected: true },
    { id: "famille-invente@group.calendar.example.test", summary: "Famille", primary: false, selected: false },
    { id: "zumba-invente@group.calendar.example.test", summary: "Zumba", primary: false, selected: false },
  ]);
});

// --- Journaux -------------------------------------------------------------------

test("logs: only known fields with harmless values, never a title, an address or a token", () => {
  const line = logLine("agenda_events", {
    action: "events", userId: USER_A, outcome: "ok", kind: "rate_limited", httpStatus: 429, reason: "rateLimitExceeded",
    calendars: 2, events: 7, skipped: 3, ms: 412, keyVersion: 1, retryAfter: 30, revoked: true, removed: 1,
    title: "Rendez-vous médecin", summary: "Dentiste", email: "personne@example.test", token: "faux-jeton-acces",
    refreshToken: "faux-jeton-reconnexion", code: "faux-code", state: "faux-state", calendarId: "famille-invente@group.calendar.example.test",
    error: new Error("faux-jeton-acces dans un message"), body: { summary: "Dentiste" },
  });
  assert.deepEqual(JSON.parse(line), {
    event: "agenda_events", action: "events", userId: USER_A, outcome: "ok", kind: "rate_limited", httpStatus: 429,
    reason: "rateLimitExceeded", calendars: 2, events: 7, skipped: 3, ms: 412, keyVersion: 1, retryAfter: 30, revoked: true, removed: 1,
  });
  for (const secret of ["médecin", "Dentiste", "example.test", "faux-jeton", "faux-code", "faux-state", "famille"]) assert.ok(!line.includes(secret), secret);
});

test("logs: a known field with a suspicious value is blanked, not written", () => {
  const parsed = JSON.parse(logLine("agenda_unlink", {
    action: "Rendez-vous chez le médecin", userId: "personne@example.test", outcome: "faux-jeton-acces.avec.des.points", kind: { summary: "Dentiste" },
    httpStatus: "429 Dentiste", reason: "Dentiste à 9 h", calendars: "deux", ms: Number.NaN, revoked: "oui", keyVersion: 1.5,
  }));
  assert.deepEqual(parsed, {
    event: "agenda_unlink", action: "[retiré]", userId: "[retiré]", outcome: "[retiré]", kind: "[retiré]",
    httpStatus: "[retiré]", reason: "[retiré]", calendars: "[retiré]", ms: "[retiré]", revoked: "[retiré]", keyVersion: "[retiré]",
  });
  assert.deepEqual(JSON.parse(logLine("Titre: Dentiste", {})), { event: "[retiré]" });
  assert.deepEqual(JSON.parse(logLine("agenda_status")), { event: "agenda_status" });
  assert.deepEqual(JSON.parse(logLine("agenda_status", null)), { event: "agenda_status" });
});

// --- Délier ---------------------------------------------------------------------

function unlinkDeps(overrides = {}) {
  const journal = [];
  const logs = [];
  const deps = {
    userId: USER_A,
    loadConnection: async (userId) => { journal.push(`load ${userId}`); return { user_id: userId, status: "active", refresh_token_enc: "texte-chiffre-invente", key_version: 1 }; },
    decrypt: async (row) => { journal.push(`decrypt v${row.key_version}`); return "faux-jeton-de-reconnexion"; },
    revoke: async (token) => { journal.push(`revoke ${token === "faux-jeton-de-reconnexion" ? "le bon jeton" : "AUTRE"}`); return true; },
    deleteConnection: async (userId) => { journal.push(`delete connection ${userId}`); },
    deleteStates: async (userId) => { journal.push(`delete states ${userId}`); },
    log: (line) => logs.push(line),
    ...overrides,
  };
  return { deps, journal, logs };
}
const deleted = (journal) => journal.filter((l) => l.startsWith("delete"));
const BOTH_DELETED = [`delete connection ${USER_A}`, `delete states ${USER_A}`];

test("unlink: the token is revoked at Google, then the account's row and states are deleted", async () => {
  const { deps, journal, logs } = unlinkDeps();
  assert.deepEqual(await unlinkFlow(deps), { linked: false, revoked: true });
  assert.deepEqual(journal, [`load ${USER_A}`, "decrypt v1", "revoke le bon jeton", ...BOTH_DELETED]);
  assert.ok(logs.every((l) => !l.includes("faux-jeton")), "aucun jeton dans les journaux");
});

test("unlink: the row is deleted even when Google refuses, fails or never answers", async () => {
  const cases = {
    "Google répond non": async () => false,
    "Google en panne": async () => { throw Object.assign(new Error("google revoke : unavailable"), { kind: "unavailable" }); },
    "Google ne répond pas (délai)": async () => { throw Object.assign(new Error("google revoke : timeout"), { kind: "timeout" }); },
    "pas de réseau": async () => { throw new TypeError("fetch failed: faux-jeton-de-reconnexion"); },
    "réponse inattendue": async () => "oui",
  };
  for (const [name, revoke] of Object.entries(cases)) {
    const { deps, journal, logs } = unlinkDeps({ revoke });
    assert.deepEqual(await unlinkFlow(deps), { linked: false, revoked: false }, name);
    assert.deepEqual(deleted(journal), BOTH_DELETED, name);
    assert.ok(logs.length >= 1, `${name} : l'échec de révocation est journalisé`);
    assert.ok(logs.every((l) => !l.includes("faux-jeton")), `${name} : aucun jeton dans les journaux`);
  }
});

test("unlink: the row is deleted even when the token cannot be decrypted or the row cannot be read", async () => {
  const noKey = unlinkDeps({ decrypt: async () => { throw Object.assign(new Error("tokenCrypto : unknown_key_version"), { code: "unknown_key_version" }); } });
  assert.deepEqual(await unlinkFlow(noKey.deps), { linked: false, revoked: false });
  assert.deepEqual(deleted(noKey.journal), BOTH_DELETED);
  assert.ok(!noKey.journal.some((l) => l.startsWith("revoke")));

  const unreadable = unlinkDeps({ loadConnection: async () => { throw new Error("base indisponible"); } });
  assert.deepEqual(await unlinkFlow(unreadable.deps), { linked: false, revoked: false });
  assert.deepEqual(deleted(unreadable.journal), BOTH_DELETED);
});

test("unlink: nothing to revoke (never linked, or token already dead) is not a failure", async () => {
  const never = unlinkDeps({ loadConnection: async () => null });
  assert.deepEqual(await unlinkFlow(never.deps), { linked: false, revoked: true });
  assert.deepEqual(never.journal, BOTH_DELETED);

  const dead = unlinkDeps({ loadConnection: async (userId) => ({ user_id: userId, status: "needs_reconnect", refresh_token_enc: null, key_version: 1 }) });
  assert.deepEqual(await unlinkFlow(dead.deps), { linked: false, revoked: true });
  assert.deepEqual(dead.journal, BOTH_DELETED);
});

test("unlink: if the database refuses to delete, the caller is told (never « unlinked » by mistake)", async () => {
  const failing = unlinkDeps({ deleteConnection: async (userId) => { failing.journal.push(`delete connection ${userId}`); throw new Error("base indisponible"); } });
  await assert.rejects(unlinkFlow(failing.deps), /unlink_failed/);
  // La suppression des state est quand même tentée, et la révocation a eu lieu.
  assert.deepEqual(failing.journal, [`load ${USER_A}`, "decrypt v1", "revoke le bon jeton", ...BOTH_DELETED]);

  const states = unlinkDeps({ deleteStates: async () => { throw new Error("base indisponible"); } });
  await assert.rejects(unlinkFlow(states.deps), /unlink_failed/);
  assert.ok(states.journal.includes(`delete connection ${USER_A}`));
});

test("unlink: a logger that throws cannot stop the deletion", async () => {
  const { deps, journal } = unlinkDeps({ revoke: async () => false, log: () => { throw new Error("journal en panne"); } });
  assert.deepEqual(await unlinkFlow(deps), { linked: false, revoked: false });
  assert.deepEqual(deleted(journal), BOTH_DELETED);
});

// --- Pureté ---------------------------------------------------------------------

test("these rules use no network, no Supabase and no Node-only module (they run in Deno as well)", async () => {
  for (const file of ["./agendaServerLogic.js", "./tokenCrypto.js", "./googleProvider.js"]) {
    const source = (await read(file)).split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    assert.doesNotMatch(source, /\bimport\b[^;]*from\s+["'](?!\.\/)/, `${file} : import hors du dossier`);
    assert.doesNotMatch(source, /\bimport\s*\(/, `${file} : import dynamique`);
    assert.doesNotMatch(source, /\b(require|Deno|process|Buffer|createClient|supabase)\b/, `${file} : dépendance d'un environnement`);
    if (file !== "./googleProvider.js") {
      assert.doesNotMatch(source, /\bfetch\b/, `${file} : réseau`);
      // Seules « adresses » permises : les noms des deux droits (des identifiants, jamais appelés).
      const urls = source.match(/https?:\/\/[^\s"'`]+/g) ?? [];
      assert.deepEqual(urls.filter((u) => u !== SCOPE_EVENTS && u !== SCOPE_LIST), [], `${file} : adresse`);
    } else {
      assert.doesNotMatch(source, /(?<![\w.])fetch\(/, `${file} : fetch global (il doit être fourni par l'appelant)`);
    }
    assert.doesNotMatch(source, /console\./, `${file} : écriture directe dans les journaux`);
  }
});
