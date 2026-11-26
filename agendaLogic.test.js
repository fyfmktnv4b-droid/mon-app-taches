import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  EVENING_HOUR, REFRESH_AFTER_MS, REQUEST_TIMEOUT_MS, GOOGLE_AUTH_ORIGIN,
  dayToShow, dayLabel, dayDateOf, summaryText, copyLabel, eventsOfDay, bannerView, EMPTY_DAY_TEXT, classifyReply, retryAfterSeconds, waitMinutes,
  shouldRead, calendarsCountText, parseReturn, linkMessage, isGoogleAuthUrl, LINK_HINT,
  RETURN_KEY, RETURN_DESTINATION, RETURN_PAGE_PATH, RETURN_MAX_AGE_MS, returnEntry, readReturnEntry,
  SETTINGS_TEXTS, readStatus, linkFromCache, agendaSettingsView, startResult, messageAfterFinish, isReturnFresh,
  unlinkClearsCopy, unlinkMessage, calendarsMessage, linkChange, readCalendars, readSavedSelection, toggleCalendar, linkAbandoned,
} from "./agendaLogic.js";
import { AGENDA_RETURN_PATH } from "./scripts/bench/fakeGoogle.js";
import { GOOGLE_AUTH_ORIGIN as SERVER_GOOGLE_AUTH_ORIGIN, GOOGLE_AUTH_URL as SERVER_GOOGLE_AUTH_URL } from "./supabase/functions/agenda/googleProvider.js";
import { isPlausibleState } from "./supabase/functions/agenda/agendaServerLogic.js";

const PARIS = "Europe/Paris";
const NEW_YORK = "America/New_York";
const at = (iso) => new Date(iso);
const STATE = "A".repeat(43);

// --- Quel jour afficher -----------------------------------------------------------

test("dayToShow: today before 20:00 local, tomorrow from 20:00", () => {
  assert.equal(EVENING_HOUR, 20);
  assert.equal(dayToShow(at("2026-11-17T18:59:00Z"), PARIS), "today"); // 19:59 à Paris
  assert.equal(dayToShow(at("2026-11-17T19:00:00Z"), PARIS), "tomorrow"); // 20:00
  assert.equal(dayToShow(at("2026-11-17T19:01:00Z"), PARIS), "tomorrow");
  assert.equal(dayToShow(at("2026-11-16T23:00:00Z"), PARIS), "today"); // minuit passé : nouveau jour
  assert.equal(dayToShow(at("2026-11-17T23:59:00Z"), PARIS), "today"); // 00:59 le lendemain
});

test("dayToShow: the time zone decides, not the clock of the server", () => {
  const instant = at("2026-11-17T19:30:00Z"); // 20:30 à Paris, 14:30 à New York
  assert.equal(dayToShow(instant, PARIS), "tomorrow");
  assert.equal(dayToShow(instant, NEW_YORK), "today");
});

test("dayToShow: daylight-saving changes do not move the 20:00 limit", () => {
  assert.equal(dayToShow(at("2026-03-28T18:59:00Z"), PARIS), "today"); // 19:59 (heure d'hiver)
  assert.equal(dayToShow(at("2026-03-28T19:00:00Z"), PARIS), "tomorrow");
  assert.equal(dayToShow(at("2026-03-29T17:59:00Z"), PARIS), "today"); // 19:59 (heure d'été, 29 mars)
  assert.equal(dayToShow(at("2026-03-29T18:00:00Z"), PARIS), "tomorrow"); // 20:00
});

test("dayLabel and dayDateOf", () => {
  assert.equal(dayLabel("today"), "Aujourd'hui");
  assert.equal(dayLabel("tomorrow"), "Demain");
  assert.equal(dayDateOf("2026-11-17", "today"), "2026-11-17");
  assert.equal(dayDateOf("2026-11-17", "tomorrow"), "2026-11-18");
  assert.equal(dayDateOf("2026-11-30", "tomorrow"), "2026-12-01");
  assert.equal(dayDateOf("2026-12-31", "tomorrow"), "2027-01-01");
  assert.equal(dayDateOf("2028-02-28", "tomorrow"), "2028-02-29");
});

// --- Ligne repliée, copie, liste ----------------------------------------------------

test("summaryText: the day written, then the number; « aucun » for 0; no number when unknown", () => {
  assert.equal(summaryText("today", 2), "Aujourd'hui dans l'agenda · 2");
  assert.equal(summaryText("tomorrow", 1), "Demain dans l'agenda · 1");
  assert.equal(summaryText("today", 0), "Aujourd'hui dans l'agenda · aucun");
  assert.equal(summaryText("tomorrow", null), "Demain dans l'agenda");
  assert.equal(summaryText("today", undefined), "Aujourd'hui dans l'agenda");
});

test("copyLabel: « copie de HH:MM » for a copy of today, « copie d'hier HH:MM » for yesterday, in the time zone of the device", () => {
  assert.equal(copyLabel("2026-11-17T07:12:00Z", PARIS, "2026-11-17"), "copie de 08:12");
  assert.equal(copyLabel("2026-11-17T07:12:00Z", NEW_YORK, "2026-11-17"), "copie de 02:12");
  assert.equal(copyLabel("2026-11-17T23:05:00.000Z", PARIS, "2026-11-18"), "copie de 00:05");
  assert.equal(copyLabel("2026-11-16T19:14:00Z", PARIS, "2026-11-17"), "copie d'hier 20:14");
  assert.equal(copyLabel("2026-11-30T10:00:00Z", PARIS, "2026-12-01"), "copie d'hier 11:00", "hier à cheval sur deux mois");
  assert.equal(copyLabel("2026-12-31T10:00:00Z", PARIS, "2027-01-01"), "copie d'hier 11:00", "hier à cheval sur deux années");
});

test("copyLabel: the day is the LOCAL day of the device, not the UTC day", () => {
  // 23:30 UTC le 16 = 00:30 le 17 à Paris : une copie d'AUJOURD'HUI pour qui est à Paris le 17.
  assert.equal(copyLabel("2026-11-16T23:30:00Z", PARIS, "2026-11-17"), "copie de 00:30");
  // Le même instant à New York (18:30 le 16) : une copie d'hier pour qui y est le 17.
  assert.equal(copyLabel("2026-11-16T23:30:00Z", NEW_YORK, "2026-11-17"), "copie d'hier 18:30");
});

test("copyLabel: any other day is written with its date, never passed off as today or yesterday", () => {
  assert.equal(copyLabel("2026-11-14T10:00:00Z", PARIS, "2026-11-17"), "copie du 14/11 à 11:00");
  assert.equal(copyLabel("2026-11-19T10:00:00Z", PARIS, "2026-11-17"), "copie du 19/11 à 11:00", "horloge revenue en arrière");
  for (const badDate of [undefined, null, "", "hier", "2026-11"]) assert.equal(copyLabel("2026-11-17T07:12:00Z", PARIS, badDate), "copie du 17/11 à 08:12", String(badDate));
});

test("copyLabel: an unreadable reading date gives nothing", () => {
  for (const bad of [undefined, null, "", "hier", "2026-13-45T99:99:99Z", 42]) assert.equal(copyLabel(bad, PARIS, "2026-11-17"), "", String(bad));
});

const ev = (id, start, title, extra = {}) => ({ id, calendarId: "principal", start, end: "23:59", title, ...extra });

test("eventsOfDay: sorted by start time, then by title; time as HH:MM", () => {
  const days = { "2026-11-17": [ev("a", "14:30", "Dentiste"), ev("b", "09:00", "Café"), ev("c", "14:30", "Appel"), ev("d", "08:05", "Train")] };
  assert.deepEqual(eventsOfDay(days, "2026-11-17").map((e) => [e.time, e.title]), [["08:05", "Train"], ["09:00", "Café"], ["14:30", "Appel"], ["14:30", "Dentiste"]]);
  assert.deepEqual(eventsOfDay(days, "2026-11-17").map((e) => e.id), ["d", "b", "c", "a"]);
});

test("eventsOfDay: an empty title becomes « (sans titre) »; blanks and line breaks are collapsed to one line", () => {
  const days = { d: [ev("a", "10:00", ""), ev("b", "10:01", "   "), ev("c", "10:02", null), ev("e", "10:03", "  Réunion\n\n  du   lundi\t ")] };
  assert.deepEqual(eventsOfDay(days, "d").map((e) => e.title), ["(sans titre)", "(sans titre)", "(sans titre)", "Réunion du lundi"]);
});

test("eventsOfDay: a hostile title stays plain text, and a very long one is cut with « … »", () => {
  const days = { d: [ev("a", "10:00", "<img src=x onerror=alert(1)>"), ev("b", "11:00", "A".repeat(5000))] };
  const [first, second] = eventsOfDay(days, "d");
  assert.equal(first.title, "<img src=x onerror=alert(1)>");
  assert.equal(second.title.length, 200);
  assert.ok(second.title.endsWith("…"));
});

test("eventsOfDay: a day that is absent, or malformed entries, give nothing to show", () => {
  assert.deepEqual(eventsOfDay({}, "2026-11-17"), []);
  assert.deepEqual(eventsOfDay(null, "2026-11-17"), []);
  assert.deepEqual(eventsOfDay({ d: "pas une liste" }, "d"), []);
  const days = { d: [null, 7, "x", {}, ev("a", "25:99", "heure fausse"), ev("b", "9:00", "heure courte"), { calendarId: "principal", start: "10:00", title: "sans identifiant" }, ev("ok", "10:00", "Bon")] };
  assert.deepEqual(eventsOfDay(days, "d").map((e) => e.title), ["Bon"]);
});

// --- Le bandeau, état par état ---------------------------------------------------------

const TODAY = "2026-11-17";
const COPY = { fetchedAt: "2026-11-17T07:12:00Z", days: { "2026-11-17": [ev("a", "14:30", "Dentiste"), ev("b", "09:00", "Café")], "2026-11-18": [] } };
const view = (over = {}) => bannerView({ link: "active", calendarList: true, reply: null, copy: COPY, day: "today", localDate: TODAY, timeZone: PARIS, ...over });
const ALL_TEXTS = [];
const remember = (v) => { ALL_TEXTS.push(v.summary, v.copy, v.note); return v; };

test("bannerView: not linked — nothing at all", () => {
  assert.deepEqual(remember(view({ link: "none" })), { visible: false, summary: "", copy: "", note: "", reconnect: false, events: [] });
  assert.equal(view({ link: "none", copy: null }).visible, false);
  assert.equal(view({ link: "active", reply: { kind: "not_linked" } }).visible, false, "une lecture qui trouve le lien défait (autre appareil) cache le bandeau");
});

test("bannerView: linked, fresh answer — count, events sorted, no copy label, no note", () => {
  const v = remember(view({ reply: { kind: "ok" } }));
  assert.deepEqual([v.visible, v.summary, v.copy, v.note, v.reconnect], [true, "Aujourd'hui dans l'agenda · 2", "", "", false]);
  assert.deepEqual(v.events.map((e) => e.time), ["09:00", "14:30"]);
});

test("bannerView: linked, local copy shown while nothing was read yet — « copie de HH:MM »", () => {
  const v = remember(view({ reply: null }));
  assert.deepEqual([v.summary, v.copy, v.note], ["Aujourd'hui dans l'agenda · 2", "copie de 08:12", ""]);
});

test("bannerView: a copy read yesterday says so — « copie d'hier HH:MM » — and still shows the day it holds", () => {
  const yesterdayCopy = { fetchedAt: "2026-11-16T19:14:00Z", days: { "2026-11-16": [ev("a", "09:00", "Hier")], "2026-11-17": [ev("b", "10:00", "Aujourd'hui")] } };
  const v = remember(view({ copy: yesterdayCopy, reply: { kind: "unavailable" } }));
  assert.deepEqual([v.summary, v.copy, v.note], ["Aujourd'hui dans l'agenda · 1", "copie d'hier 20:14", ""]);
  assert.deepEqual(v.events.map((e) => e.title), ["Aujourd'hui"]);
});

test("bannerView: a refused, failed or offline read keeps the copy on screen, with no error note", () => {
  for (const reply of [{ kind: "rate_limited", seconds: 40 }, { kind: "unavailable" }, { kind: "offline" }, { kind: "other" }]) {
    const v = remember(view({ reply }));
    assert.deepEqual([v.summary, v.copy, v.note, v.reconnect], ["Aujourd'hui dans l'agenda · 2", "copie de 08:12", "", false], reply.kind);
  }
});

test("bannerView: « aucun » only for a day that is in the copy with 0 events", () => {
  const v = remember(view({ day: "tomorrow", reply: { kind: "ok" } }));
  assert.equal(v.summary, "Demain dans l'agenda · aucun");
  assert.deepEqual(v.events, []);
});

test("bannerView: a day missing from the copy counts as « no copy » — never « aucun »", () => {
  const yesterdayCopy = { fetchedAt: "2026-11-16T07:12:00Z", days: { "2026-11-16": [ev("a", "09:00", "Hier")], "2026-11-17": [] } };
  for (const [copy, day, localDate] of [
    [yesterdayCopy, "tomorrow", "2026-11-18"], // demain 19 : absent
    [yesterdayCopy, "today", "2026-11-19"],    // copie très ancienne : jour absent
    [{ fetchedAt: COPY.fetchedAt, days: {} }, "today", TODAY],
    [{ fetchedAt: COPY.fetchedAt, days: { [TODAY]: "pas une liste" } }, "today", TODAY],
    [{ fetchedAt: COPY.fetchedAt }, "today", TODAY],
    [null, "today", TODAY],
  ]) {
    const v = remember(view({ copy, day, localDate, reply: null }));
    assert.ok(!/aucun · aucun|· aucun/.test(v.summary), `« aucun » affiché sans le savoir : ${v.summary}`);
    assert.doesNotMatch(v.summary, /·/, "aucun nombre quand on ne sait pas");
    assert.equal(v.copy, "", "pas de « copie de » quand il n'y a pas de copie de ce jour");
    assert.deepEqual(v.events, []);
    assert.notEqual(v.note, "", "un message neutre à la place");
  }
});

test("bannerView: no copy — a neutral note that says what is going on", () => {
  const none = { copy: null };
  assert.equal(remember(view({ ...none, reply: null })).note, "Agenda pas encore lu.");
  assert.equal(remember(view({ ...none, reply: { kind: "unavailable" } })).note, "Agenda momentanément indisponible.");
  assert.equal(remember(view({ ...none, reply: { kind: "other" } })).note, "Agenda momentanément indisponible.");
  assert.equal(remember(view({ ...none, reply: { kind: "offline" } })).note, "Pas de réseau : l'agenda n'est pas disponible pour l'instant.");
  assert.equal(remember(view({ ...none, reply: { kind: "rate_limited", seconds: 37 } })).note, "Agenda déjà lu à l'instant, nouvel essai dans 1 min.");
});

test("unfolded day known and empty: the approved text, which never claims the day is free (all-day events are hidden)", () => {
  assert.equal(EMPTY_DAY_TEXT, "Aucun événement avec une heure ce jour-là.");
  assert.doesNotMatch(EMPTY_DAY_TEXT, /rien de prévu|libre/i);
});

test("bannerView: « nouvel essai dans N min » rounds up, 1 at least", () => {
  const note = (seconds) => view({ copy: null, reply: { kind: "rate_limited", seconds } }).note;
  assert.equal(note(1), "Agenda déjà lu à l'instant, nouvel essai dans 1 min.");
  assert.equal(note(60), "Agenda déjà lu à l'instant, nouvel essai dans 1 min.");
  assert.equal(note(61), "Agenda déjà lu à l'instant, nouvel essai dans 2 min.");
  assert.equal(note(90), "Agenda déjà lu à l'instant, nouvel essai dans 2 min.");
  assert.equal(note(0), "Agenda déjà lu à l'instant, nouvel essai dans 1 min.");
  assert.equal(note(undefined), "Agenda déjà lu à l'instant, nouvel essai dans 1 min.");
});

test("waitMinutes: seconds rounded up to whole minutes, 1 at least", () => {
  assert.deepEqual([0, 1, 59, 60, 61, 119, 120, 121, 3600].map(waitMinutes), [1, 1, 1, 1, 2, 2, 2, 3, 60]);
  for (const bad of [undefined, null, NaN, -4, "x"]) assert.equal(waitMinutes(bad), 1, String(bad));
});

test("bannerView: to reconnect — the button, a neutral note, and the old copy if it has the day", () => {
  const v = remember(view({ link: "reconnect", reply: { kind: "needs_reconnect" } }));
  assert.equal(v.visible, true);
  assert.equal(v.reconnect, true);
  assert.equal(v.note, "Google Agenda te demande de te reconnecter.");
  assert.equal(v.summary, "Aujourd'hui dans l'agenda · 2");
  const bare = remember(view({ link: "reconnect", copy: null, reply: null }));
  assert.deepEqual([bare.visible, bare.reconnect, bare.summary, bare.note], [true, true, "Aujourd'hui dans l'agenda", "Google Agenda te demande de te reconnecter."]);
});

test("bannerView: a read that finds the link dead turns into « to reconnect » even if the status said active", () => {
  const v = remember(view({ link: "active", reply: { kind: "needs_reconnect" } }));
  assert.equal(v.reconnect, true);
});

test("bannerView: the unfolded day is the one given, never recomputed (no clock inside)", () => {
  assert.match(view({ day: "today" }).summary, /^Aujourd'hui/);
  assert.match(view({ day: "tomorrow" }).summary, /^Demain/);
});

test("every text of the app speaks to « tu » and never shows an error word or an exclamation", () => {
  const messages = [
    LINK_HINT,
    ...[{ returned: "denied" }, { returned: "failed" }, { returned: "invalid" },
      { status: 200, body: { calendarList: true } }, { status: 200, body: { calendarList: false } },
      { status: 400, body: { error: "events_scope_refused" } }, { status: 400, body: { error: "bad_state" } },
      { status: 400, body: { error: "state_expired" } }, { status: 400, body: { error: "bad_code" } },
      { status: 429, body: {}, retryAfter: "90" }, { status: 503, body: { error: "google_unavailable" } },
      { status: 500, body: {} }, { error: "offline" }, { error: "timeout" }, { status: 401, body: {} }].map(linkMessage),
    ...[0, 1, 2, 5].map((n) => calendarsCountText(n, true)), calendarsCountText(1, false),
    ...ALL_TEXTS,
  ].filter(Boolean);
  assert.ok(messages.length > 25);
  for (const text of messages) {
    assert.doesNotMatch(text, /\b(vous|votre|vos)\b/i, text);
    assert.doesNotMatch(text, /\b\w+ez\b/i, `forme en « -ez » : ${text}`);
    assert.doesNotMatch(text, /erreur|échec|!/i, text);
  }
});

// --- Lire la réponse de la fonction ----------------------------------------------------

test("classifyReply: what the function answered, in one word", () => {
  const ok = { linked: true, status: "active", fetchedAt: "2026-11-17T07:12:00.000Z", days: { "2026-11-17": [] } };
  assert.deepEqual(classifyReply({ status: 200, body: ok }), { kind: "ok" });
  assert.deepEqual(classifyReply({ status: 200, body: { linked: false } }), { kind: "not_linked" });
  assert.deepEqual(classifyReply({ status: 200, body: { linked: true, status: "needs_reconnect" } }), { kind: "needs_reconnect" });
  assert.deepEqual(classifyReply({ status: 409, body: { error: "needs_reconnect" } }), { kind: "needs_reconnect" });
  assert.deepEqual(classifyReply({ status: 409, body: { error: "not_linked" } }), { kind: "not_linked" });
  assert.deepEqual(classifyReply({ status: 429, body: { error: "too_many_requests" }, retryAfter: "37" }), { kind: "rate_limited", seconds: 37 });
  assert.deepEqual(classifyReply({ status: 429, body: { error: "too_many_requests" } }), { kind: "rate_limited", seconds: 60 });
  for (const status of [500, 503]) assert.deepEqual(classifyReply({ status, body: { error: "google_unavailable" } }), { kind: "unavailable" }, String(status));
  assert.deepEqual(classifyReply({ status: 503, body: { error: "auth_unavailable" } }), { kind: "unavailable" });
  assert.deepEqual(classifyReply({ error: "timeout" }), { kind: "unavailable" });
  assert.deepEqual(classifyReply({ error: "network" }), { kind: "unavailable" });
  assert.deepEqual(classifyReply({ error: "offline" }), { kind: "offline" });
});

test("classifyReply: anything else is « other » — a 200 without days is not « ok »", () => {
  for (const reply of [{ status: 401, body: { error: "unauthorized" } }, { status: 400, body: { error: "bad_date" } }, { status: 200, body: { linked: true, status: "active" } },
    { status: 200, body: { linked: true, status: "active", days: "x" } }, { status: 200, body: null }, { status: 200, body: "texte" }, {}, undefined, null]) {
    assert.deepEqual(classifyReply(reply), { kind: "other" }, JSON.stringify(reply));
  }
});

test("retryAfterSeconds: whole seconds from the header, 1 to 3600; 60 when unreadable", () => {
  assert.deepEqual(["37", " 12 ", "1", "3600", "0", "99999"].map(retryAfterSeconds), [37, 12, 1, 3600, 1, 3600]);
  for (const bad of ["-5", "abc", "", null, undefined, "1.5", "1e3", "12 s", 37]) assert.equal(retryAfterSeconds(bad), 60, String(bad));
});

// --- Quand relire ------------------------------------------------------------------------

test("shouldRead: never when not linked, offline, busy, or before the end of a Retry-After", () => {
  const now = at("2026-11-17T09:00:00Z");
  const base = { linked: true, online: true, now, lastReadAt: null, retryUntil: null, trigger: "enter", busy: false };
  assert.deepEqual(shouldRead(base), { read: true, reason: "go" });
  assert.deepEqual(shouldRead({ ...base, linked: false }), { read: false, reason: "not_linked" });
  assert.deepEqual(shouldRead({ ...base, online: false }), { read: false, reason: "offline" });
  assert.deepEqual(shouldRead({ ...base, busy: true }), { read: false, reason: "busy" });
  assert.deepEqual(shouldRead({ ...base, retryUntil: now.getTime() + 1000 }), { read: false, reason: "waiting_retry" });
  assert.deepEqual(shouldRead({ ...base, retryUntil: now.getTime() }), { read: true, reason: "go" }, "l'attente est finie à l'instant exact");
  assert.deepEqual(shouldRead({ ...base, retryUntil: now.getTime() - 1 }), { read: true, reason: "go" });
  assert.deepEqual(shouldRead({ ...base, trigger: "foreground", retryUntil: now.getTime() + 1000 }), { read: false, reason: "waiting_retry" });
});

test("shouldRead: on entering the app, always (once the rules above are met); on return to the foreground, only after more than 5 minutes", () => {
  assert.equal(REFRESH_AFTER_MS, 5 * 60 * 1000);
  const now = at("2026-11-17T09:00:00Z");
  const base = { linked: true, online: true, now, retryUntil: null, busy: false };
  const ago = (ms) => now.getTime() - ms;
  assert.equal(shouldRead({ ...base, trigger: "enter", lastReadAt: ago(1000) }).read, true);
  assert.equal(shouldRead({ ...base, trigger: "foreground", lastReadAt: ago(4 * 60000 + 59000) }).read, false);
  assert.deepEqual(shouldRead({ ...base, trigger: "foreground", lastReadAt: ago(4 * 60000 + 59000) }), { read: false, reason: "recent" });
  assert.equal(shouldRead({ ...base, trigger: "foreground", lastReadAt: ago(5 * 60000) }).read, false, "exactement 5 minutes : pas encore plus");
  assert.equal(shouldRead({ ...base, trigger: "foreground", lastReadAt: ago(5 * 60000 + 1000) }).read, true);
  assert.equal(shouldRead({ ...base, trigger: "foreground", lastReadAt: null }).read, true, "jamais lu : on lit");
  assert.equal(shouldRead({ ...base, trigger: "foreground", lastReadAt: ago(-60000) }).read, true, "horloge revenue en arrière : on relit plutôt que de rester figé");
  assert.equal(REQUEST_TIMEOUT_MS, 6000);
});

test("shouldRead: an unknown trigger reads nothing", () => {
  assert.equal(shouldRead({ linked: true, online: true, now: at("2026-11-17T09:00:00Z"), lastReadAt: null, retryUntil: null, trigger: "peut-être", busy: false }).read, false);
});

// --- Réglages -------------------------------------------------------------------------------

test("calendarsCountText: « N agendas choisis » without names; the main agenda alone when the list right is missing", () => {
  assert.equal(calendarsCountText(0, true), "0 agenda choisi");
  assert.equal(calendarsCountText(1, true), "1 agenda choisi");
  assert.equal(calendarsCountText(2, true), "2 agendas choisis");
  assert.equal(calendarsCountText(12, true), "12 agendas choisis");
  assert.equal(calendarsCountText(1, false), "Agenda principal seulement");
  assert.equal(calendarsCountText(undefined, true), "");
  assert.equal(calendarsCountText(-1, true), "");
});

// --- Retour de Google --------------------------------------------------------------------------

test("parseReturn: the code and the state when the person agreed", () => {
  assert.deepEqual(parseReturn(`?code=4%2F0AbCd&state=${STATE}&scope=x`), { kind: "granted", code: "4/0AbCd", state: STATE });
  assert.deepEqual(parseReturn(`code=abc&state=${STATE}`), { kind: "granted", code: "abc", state: STATE });
});

test("parseReturn: access_denied is a refusal; another Google error is a failure; the state is still required", () => {
  assert.deepEqual(parseReturn(`?error=access_denied&state=${STATE}`), { kind: "denied", state: STATE });
  assert.deepEqual(parseReturn(`?error=admin_policy_enforced&state=${STATE}`), { kind: "failed", state: STATE });
  assert.deepEqual(parseReturn("?error=access_denied"), { kind: "invalid" });
});

test("parseReturn: anything unusable is « invalid »", () => {
  const long = "x".repeat(2049);
  for (const search of ["", "?", null, undefined, 12, "?code=abc", `?state=${STATE}`, `?code=&state=${STATE}`, `?code=abc&state=court`,
    `?code=abc&state=${STATE}&state=${STATE}`, `?code=a&code=b&state=${STATE}`, `?code=${long}&state=${STATE}`,
    `?code=abc&error=access_denied&state=${STATE}`, `?code=abc&state=${"é".repeat(43)}`, "?a=b"]) {
    assert.deepEqual(parseReturn(search), { kind: "invalid" }, String(search));
  }
});

test("parseReturn: the state rule is the server's rule", () => {
  for (const state of [STATE, "a-b_".repeat(10) + "abc", "A".repeat(42), "A".repeat(44), "A".repeat(42) + "=", "A".repeat(42) + " ", ""]) {
    assert.equal(parseReturn(`?code=abc&state=${encodeURIComponent(state)}`).kind === "granted", isPlausibleState(state), JSON.stringify(state));
  }
});

test("linkMessage: one message per outcome, in the words of the bench", () => {
  assert.equal(linkMessage({ status: 200, body: { linked: true, status: "active", calendarList: true } }), "Google Agenda est lié.");
  assert.match(linkMessage({ status: 200, body: { calendarList: false } }), /lié.*agenda principal/i);
  assert.match(linkMessage({ status: 400, body: { error: "events_scope_refused" } }), /événements.*coche les deux cases/i);
  for (const error of ["bad_state", "state_expired", "bad_code"]) assert.match(linkMessage({ status: 400, body: { error } }), /expiré.*recommence/i, error);
  assert.match(linkMessage({ status: 429, body: {}, retryAfter: "90" }), /réessaie dans 2 min/i);
  assert.match(linkMessage({ status: 429, body: {} }), /réessaie dans 1 min/i);
  assert.match(linkMessage({ status: 503, body: { error: "google_unavailable" } }), /ne répond pas.*réessaie/i);
  assert.match(linkMessage({ error: "timeout" }), /ne répond pas.*réessaie/i);
  assert.match(linkMessage({ error: "offline" }), /pas de réseau.*réessaie/i);
  assert.match(linkMessage({ returned: "denied" }), /refus/i);
  assert.match(linkMessage({ returned: "failed" }), /recommence/i);
  assert.match(linkMessage({ returned: "invalid" }), /recommence/i);
  assert.match(linkMessage({ status: 401, body: {} }), /réessaie/i);
  assert.match(linkMessage(undefined), /réessaie/i);
  assert.match(LINK_HINT, /deux cases/i);
  assert.match(LINK_HINT, /^Coche les deux cases/);
});

// --- Page de retour : ce qui est rangé, et comment l'app le relit ------------------------------

const NOW = Date.parse("2026-11-24T09:00:00.000Z");

test("return page constants: fixed destination, key, page path shared with the bench and the server", () => {
  assert.equal(RETURN_DESTINATION, "./index.html");
  assert.equal(RETURN_KEY, "mon-app-taches.agendaReturn");
  assert.equal(RETURN_PAGE_PATH, AGENDA_RETURN_PATH);
  const server = readFileSync(new URL("./supabase/functions/agenda/agendaHandler.js", import.meta.url), "utf8");
  assert.ok(server.includes(`endsWith(${JSON.stringify(RETURN_PAGE_PATH)})`), "le serveur exige la même page de retour");
  assert.equal(RETURN_MAX_AGE_MS, 10 * 60 * 1000, "même durée que le state côté serveur (migration 0008)");
});

test("returnEntry: granted keeps code, state and time; denied and failed keep only kind and time", () => {
  assert.deepEqual(returnEntry(`?code=4%2F0abc&state=${STATE}&scope=x&authuser=0`, NOW), { kind: "granted", code: "4/0abc", state: STATE, at: NOW });
  assert.deepEqual(returnEntry(`?error=access_denied&state=${STATE}&error_description=texte`, NOW), { kind: "denied", at: NOW });
  assert.deepEqual(returnEntry(`?error=server_error&state=${STATE}`, NOW), { kind: "failed", at: NOW });
});

test("returnEntry: an empty, odd, doubled or oversized address keeps nothing", () => {
  const padded = `?code=abc&state=${STATE}&pad=${"x".repeat(4096)}`;
  for (const search of ["", "?", "?next=https://example.test/", `?code=abc&state=${STATE}&state=${STATE}`, `?code=abc&state=court`,
    `?code=${"x".repeat(2049)}&state=${STATE}`, `?code=abc&error=access_denied&state=${STATE}`, padded, null, undefined, 42]) {
    assert.equal(returnEntry(search, NOW), null, String(search).slice(0, 60));
  }
  assert.equal(returnEntry(`?code=abc&state=${STATE}`, Number.NaN), null, "sans heure valable, rien");
  assert.equal(returnEntry(`?code=abc&state=${STATE}`, "now"), null);
});

test("readReturnEntry: gives back what the page stored, while it is fresh", () => {
  const granted = { kind: "granted", code: "4/0abc", state: STATE, at: NOW };
  assert.deepEqual(readReturnEntry(JSON.stringify(granted), NOW), granted);
  assert.deepEqual(readReturnEntry(JSON.stringify(granted), NOW + RETURN_MAX_AGE_MS), granted, "10 minutes pile : encore bon");
  assert.deepEqual(readReturnEntry(JSON.stringify({ kind: "denied", at: NOW }), NOW + 1000), { kind: "denied", at: NOW });
  assert.deepEqual(readReturnEntry(JSON.stringify({ kind: "failed", at: NOW }), NOW), { kind: "failed", at: NOW });
  assert.deepEqual(readReturnEntry(JSON.stringify({ ...granted, extra: "ignoré" }), NOW), granted, "rien d'autre ne passe");
});

test("readReturnEntry: stale, from the future, malformed or foreign entries are refused", () => {
  const granted = { kind: "granted", code: "4/0abc", state: STATE, at: NOW };
  const cases = [
    [JSON.stringify(granted), NOW + RETURN_MAX_AGE_MS + 1, "trop vieille"],
    [JSON.stringify(granted), NOW - 1, "venue du futur"],
    [JSON.stringify(granted), Number.NaN, "heure de lecture illisible"],
    [JSON.stringify({ ...granted, state: "court" }), NOW, "state mal formé"],
    [JSON.stringify({ ...granted, code: "" }), NOW, "code vide"],
    [JSON.stringify({ ...granted, code: "x".repeat(2049) }), NOW, "code trop long"],
    [JSON.stringify({ kind: "granted", at: NOW }), NOW, "accord sans code"],
    [JSON.stringify({ kind: "invalid", at: NOW }), NOW, "genre inconnu"],
    [JSON.stringify({ kind: "denied", at: "hier" }), NOW, "heure illisible"],
    [JSON.stringify([granted]), NOW, "tableau"],
    ["{pas du json", NOW, "JSON cassé"],
    [null, NOW, "absente"],
    [undefined, NOW, "absente"],
  ];
  for (const [raw, now, label] of cases) assert.equal(readReturnEntry(raw, now), null, label);
});

// --- Adresse de Google -------------------------------------------------------------------------

test("isGoogleAuthUrl: only the consent screen of Google, over https", () => {
  assert.equal(GOOGLE_AUTH_ORIGIN, SERVER_GOOGLE_AUTH_ORIGIN, "la constante de l'app doit rester celle du serveur");
  assert.equal(isGoogleAuthUrl(SERVER_GOOGLE_AUTH_URL), true);
  assert.equal(isGoogleAuthUrl(`${SERVER_GOOGLE_AUTH_URL}?client_id=x&state=${STATE}`), true);
  for (const bad of ["https://accounts.google.com.example.test/o/oauth2/v2/auth", "https://example.test/https://accounts.google.com/o/oauth2/v2/auth",
    "http://accounts.google.com/o/oauth2/v2/auth", "https://accounts.google.com@example.test/o/oauth2/v2/auth", "https://user:pw@accounts.google.com/o/oauth2/v2/auth",
    "https://accounts.google.com/", "https://accounts.google.com/o/other", "https://accounts.google.com:8443/o/oauth2/v2/auth",
    "javascript:alert(1)", "//accounts.google.com/o/oauth2/v2/auth", "", "pas une adresse", null, undefined, 3]) {
    assert.equal(isGoogleAuthUrl(bad), false, String(bad));
  }
});

// --- Réglages : ce que dit « status », la copie locale, le bloc --------------------------------

const ACTIVE = { linked: true, status: "active", calendarList: true, selectedCount: 2 };
const RECONNECT = { linked: true, status: "reconnect", calendarList: true, selectedCount: 1 };

test("readStatus: what the database knows, nothing else; anything unreadable is « unknown » (null)", () => {
  assert.deepEqual(readStatus({ status: 200, body: { linked: false } }), { linked: false });
  assert.deepEqual(readStatus({ status: 200, body: { linked: true, status: "active", calendarList: true, selected: ["principal", "sport"] } }), ACTIVE);
  assert.deepEqual(readStatus({ status: 200, body: { linked: true, status: "needs_reconnect", calendarList: false, selected: ["principal"] } }),
    { linked: true, status: "reconnect", calendarList: false, selectedCount: 1 }, "needs_reconnect du serveur = « reconnect » de la copie locale");
  for (const reply of [
    { status: 200, body: { linked: true, status: "bizarre", calendarList: true, selected: [] } },
    { status: 200, body: { linked: true, status: "active", calendarList: "oui", selected: [] } },
    { status: 200, body: { linked: true, status: "active", calendarList: true, selected: "principal" } },
    { status: 200, body: { linked: true, status: "active", calendarList: true, selected: [3] } },
    { status: 200, body: { linked: true, status: "active", calendarList: true } },
    { status: 200, body: null }, { status: 200, body: [] },
    { status: 429, body: {}, retryAfter: "60" }, { status: 503, body: { error: "auth_unavailable" } }, { status: 401, body: {} },
    { error: "offline" }, { error: "timeout" }, null, undefined,
  ]) assert.equal(readStatus(reply), null, JSON.stringify(reply));
});

test("linkFromCache: the local copy gives the same shape; nothing usable gives null", () => {
  assert.deepEqual(linkFromCache({ status: "active", calendarList: true, selectedCount: 2, fetchedAt: null, days: null }), ACTIVE);
  assert.deepEqual(linkFromCache({ status: "reconnect", calendarList: null, selectedCount: null, fetchedAt: null, days: null }),
    { linked: true, status: "reconnect", calendarList: null, selectedCount: null }, "une copie faite par une lecture ne connaît pas le choix");
  for (const cache of [null, undefined, {}, { status: "needs_reconnect" }, { status: "active", calendarList: "x", selectedCount: 1 }, { status: "active", calendarList: true, selectedCount: -1 }]) {
    assert.equal(linkFromCache(cache), null, JSON.stringify(cache));
  }
});

const SETTINGS_SEEN = [];
const settingsView = (input) => {
  const v = agendaSettingsView(input);
  SETTINGS_SEEN.push(v.line, v.hint, v.count, v.offline, v.confirm?.question);
  return v;
};
const NO_BUTTON = { link: false, reconnect: false, unlink: false, calendars: false };

test("agendaSettingsView: not linked — « Lier », with the reminder to tick both boxes", () => {
  const v = settingsView({ link: { linked: false } });
  assert.equal(v.state, "none");
  assert.equal(v.line, SETTINGS_TEXTS.notLinked);
  assert.equal(v.hint, LINK_HINT);
  assert.deepEqual(v.buttons, { ...NO_BUTTON, link: true });
  assert.equal(v.disabled, false);
  assert.equal(v.count, "");
  assert.equal(v.confirm, null);
});

test("agendaSettingsView: linked — the number of agendas without names, the choice and « Délier »", () => {
  const v = settingsView({ link: ACTIVE });
  assert.equal(v.state, "active");
  assert.equal(v.line, SETTINGS_TEXTS.active);
  assert.equal(SETTINGS_TEXTS.active, "Lié, en lecture seule : l'app ne modifie jamais ton agenda. Les événements « toute la journée » ne sont pas affichés.",
    "les « toute la journée » sont écartés en P1 : la personne doit le savoir");
  assert.equal(v.count, "2 agendas choisis");
  assert.deepEqual(v.buttons, { ...NO_BUTTON, calendars: true, unlink: true });
  assert.equal(v.hint, "");
  assert.equal(settingsView({ link: { ...ACTIVE, calendarList: false, selectedCount: 1 } }).count, "Agenda principal seulement");
  assert.equal(settingsView({ link: { ...ACTIVE, calendarList: null, selectedCount: null } }).count, "", "choix inconnu : rien plutôt qu'un nombre faux");
});

test("agendaSettingsView: to reconnect — « Reconnecter » and « Délier », the reminder, no choice of agendas", () => {
  const v = settingsView({ link: RECONNECT });
  assert.equal(v.state, "reconnect");
  assert.equal(v.line, SETTINGS_TEXTS.reconnect);
  assert.equal(v.hint, LINK_HINT);
  assert.deepEqual(v.buttons, { ...NO_BUTTON, reconnect: true, unlink: true });
});

test("agendaSettingsView: unknown state (no answer, no copy) — a neutral line and no button, never « pas lié »", () => {
  for (const link of [null, undefined]) {
    const v = settingsView({ link });
    assert.equal(v.state, "unknown");
    assert.equal(v.line, SETTINGS_TEXTS.unknown);
    assert.deepEqual(v.buttons, NO_BUTTON);
    assert.notEqual(v.line, SETTINGS_TEXTS.notLinked);
  }
});

test("agendaSettingsView: a « finish » under way — « en cours », no button at all, whatever the copy says", () => {
  for (const link of [null, { linked: false }, ACTIVE, RECONNECT]) {
    const v = settingsView({ link, busy: "finishing" });
    assert.equal(v.state, "linking");
    assert.equal(v.line, SETTINGS_TEXTS.linking);
    assert.deepEqual(v.buttons, NO_BUTTON);
    assert.equal(v.disabled, true);
  }
});

test("agendaSettingsView: during « start » or « unlink », the buttons stay but are greyed", () => {
  for (const busy of ["starting", "unlinking"]) {
    assert.equal(settingsView({ link: { linked: false }, busy }).disabled, true, busy);
    assert.equal(settingsView({ link: ACTIVE, busy }).disabled, true, busy);
  }
});

test("agendaSettingsView: offline — what the copy says, buttons greyed, one neutral line; online, no such line", () => {
  const v = settingsView({ link: ACTIVE, online: false });
  assert.equal(v.state, "active");
  assert.equal(v.count, "2 agendas choisis");
  assert.equal(v.disabled, true);
  assert.equal(v.offline, SETTINGS_TEXTS.offline);
  assert.equal(settingsView({ link: null, online: false }).state, "unknown");
  assert.equal(settingsView({ link: ACTIVE }).offline, "");
});

test("agendaSettingsView: « Délier » asks first — « Oui, délier » or keep the link", () => {
  const v = settingsView({ link: ACTIVE, confirming: true });
  assert.deepEqual(v.confirm, { question: SETTINGS_TEXTS.unlinkQuestion, yes: SETTINGS_TEXTS.unlinkConfirm, no: SETTINGS_TEXTS.unlinkCancel });
  assert.equal(v.buttons.unlink, false, "la question remplace le bouton");
  assert.equal(SETTINGS_TEXTS.unlinkConfirm, "Oui, délier");
  assert.equal(settingsView({ link: RECONNECT, confirming: true }).confirm?.yes, "Oui, délier");
  assert.equal(settingsView({ link: { linked: false }, confirming: true }).confirm, null, "rien à délier");
  assert.equal(settingsView({ link: null, confirming: true }).confirm, null);
  assert.equal(settingsView({ link: ACTIVE, busy: "finishing", confirming: true }).confirm, null);
});

// --- Lier : départ, fin, retour trop vieux, liaison abandonnée -------------------------------------

test("startResult: leave only for the consent screen of Google; otherwise a message and no departure", () => {
  const url = `${SERVER_GOOGLE_AUTH_URL}?client_id=x&state=${STATE}`;
  assert.deepEqual(startResult({ status: 200, body: { url } }), { url });
  for (const bad of ["https://example.test/o/oauth2/v2/auth", "javascript:alert(1)", "", 3, null]) {
    const r = startResult({ status: 200, body: { url: bad } });
    assert.equal(r.url, undefined, String(bad));
    assert.equal(r.message, SETTINGS_TEXTS.linkNotDone);
  }
  assert.match(startResult({ status: 429, body: {}, retryAfter: "600" }).message, /trop d'essais.*10 min/i);
  assert.match(startResult({ error: "offline" }).message, /pas de réseau/i);
  assert.match(startResult({ error: "timeout" }).message, /ne répond pas/i);
  assert.match(startResult({ status: 503, body: {} }).message, /ne répond pas/i);
  assert.equal(startResult({ status: 401, body: {} }).message, SETTINGS_TEXTS.linkNotDone);
  assert.equal(startResult({ status: 200, body: { linked: true } }).message, SETTINGS_TEXTS.linkNotDone, "un 200 sans adresse n'est jamais « lié »");
  assert.equal(startResult(undefined).message, SETTINGS_TEXTS.linkNotDone);
});

test("messageAfterFinish: a clear answer speaks for itself; a lost answer is settled by « status »", () => {
  const ok = { status: 200, body: { linked: true, status: "active", calendarList: true } };
  assert.equal(messageAfterFinish(ok, null), "Google Agenda est lié.");
  assert.match(messageAfterFinish({ status: 400, body: { error: "bad_state" } }, ACTIVE), /expiré.*recommence/i, "un refus net reste un refus, même si un ancien lien existe");
  for (const lost of [{ error: "timeout" }, { error: "network" }, { status: 503, body: {} }, { status: 500, body: {} }]) {
    assert.equal(messageAfterFinish(lost, ACTIVE), "Google Agenda est lié.", JSON.stringify(lost));
    assert.match(messageAfterFinish(lost, { ...ACTIVE, calendarList: false }), /agenda principal/i);
    assert.match(messageAfterFinish(lost, { linked: false }), /ne répond pas/i);
    assert.match(messageAfterFinish(lost, RECONNECT), /ne répond pas/i);
    assert.match(messageAfterFinish(lost, null), /ne répond pas/i);
  }
  assert.match(messageAfterFinish({ error: "offline" }, ACTIVE), /pas de réseau/i, "hors-ligne : la réponse n'est pas perdue, la demande n'est jamais partie");
});

test("linkMessage: a return that waited too long for the session says it expired", () => {
  assert.match(linkMessage({ returned: "expired" }), /expiré.*recommence/i);
});

test("isReturnFresh: 10 minutes at most after the return, never from the future", () => {
  const entry = { kind: "granted", code: "c", state: STATE, at: NOW };
  assert.equal(isReturnFresh(entry, NOW), true);
  assert.equal(isReturnFresh(entry, NOW + RETURN_MAX_AGE_MS), true);
  assert.equal(isReturnFresh(entry, NOW + RETURN_MAX_AGE_MS + 1), false);
  assert.equal(isReturnFresh(entry, NOW - 1), false);
  for (const bad of [null, {}, { at: "hier" }]) assert.equal(isReturnFresh(bad, NOW), false);
  assert.equal(isReturnFresh(entry, Number.NaN), false);
});

test("linkAbandoned: only after a departure, and never while a « start » or « finish » is under way", () => {
  assert.equal(linkAbandoned({ startedAt: NOW, inFlight: false }), true);
  assert.equal(linkAbandoned({ startedAt: NOW, inFlight: true }), false);
  assert.equal(linkAbandoned({ startedAt: null, inFlight: false }), false);
  assert.equal(linkAbandoned({ startedAt: undefined, inFlight: false }), false);
  assert.equal(linkAbandoned({}), false);
  assert.equal(SETTINGS_TEXTS.linkNotDone, "La liaison n'a pas abouti. Réessaie.");
  assert.equal(linkMessage(undefined), SETTINGS_TEXTS.linkNotDone, "même texte que l'échec générique de la liaison");
});

// --- Délier --------------------------------------------------------------------------------------

test("unlinkClearsCopy: the copy goes as soon as the server answers « no longer linked », revoked or not", () => {
  assert.equal(unlinkClearsCopy({ status: 200, body: { linked: false, revoked: true } }), true);
  assert.equal(unlinkClearsCopy({ status: 200, body: { linked: false, revoked: false } }), true);
  for (const kept of [{ error: "offline" }, { error: "timeout" }, { error: "network" }, { status: 503, body: {} }, { status: 500, body: {} },
    { status: 429, body: {} }, { status: 401, body: {} }, { status: 200, body: { linked: true } }, { status: 200, body: null }, null]) {
    assert.equal(unlinkClearsCopy(kept), false, JSON.stringify(kept));
  }
});

test("unlinkMessage: done, done without Google's word, or nothing changed", () => {
  assert.equal(unlinkMessage({ status: 200, body: { linked: false, revoked: true } }), "Google Agenda est délié.");
  const unconfirmed = unlinkMessage({ status: 200, body: { linked: false, revoked: false } });
  assert.match(unconfirmed, /délié/i);
  assert.match(unconfirmed, /compte Google/i, "conseille de retirer l'accès dans le compte Google");
  assert.match(unlinkMessage({ error: "offline" }), /pas de réseau.*reste/i);
  assert.match(unlinkMessage({ error: "timeout" }), /ne répond pas/i);
  assert.match(unlinkMessage({ status: 503, body: {} }), /ne répond pas/i);
  assert.match(unlinkMessage({ status: 429, body: {}, retryAfter: "120" }), /2 min/);
  assert.match(unlinkMessage({ status: 401, body: {} }), /réessaie/i);
  assert.match(unlinkMessage(null), /réessaie/i);
});

// --- Choix des agendas -------------------------------------------------------------------------------

test("readCalendars: id, name (plain text, cleaned), primary, ticked; malformed entries left out", () => {
  const reply = { status: 200, body: { calendarList: true, calendars: [
    { id: "principal", summary: "Agenda principal", primary: true, selected: true },
    { id: "sport", summary: "  Sport\n du  soir ", primary: false, selected: false },
    { id: "vide", summary: "", primary: false, selected: false },
    { id: "html", summary: "<img src=x onerror=1>", primary: false, selected: true },
    { id: "long", summary: "A".repeat(500), primary: false, selected: false },
    { id: "", summary: "sans id" }, { summary: "sans id" }, { id: 4, summary: "id nombre" }, null, "texte",
    { id: "sport", summary: "doublon", primary: false, selected: true },
  ] } };
  const read = readCalendars(reply);
  assert.equal(read.calendarList, true);
  assert.deepEqual(read.calendars.map((c) => c.id), ["principal", "sport", "vide", "html", "long"]);
  assert.deepEqual(read.calendars[0], { id: "principal", name: "Agenda principal", primary: true, selected: true });
  assert.equal(read.calendars[1].name, "Sport du soir");
  assert.equal(read.calendars[1].selected, false);
  assert.equal(read.calendars[2].name, SETTINGS_TEXTS.noName);
  assert.equal(read.calendars[3].name, "<img src=x onerror=1>", "un nom reste du TEXTE : l'appelant le pose avec textContent");
  assert.equal(read.calendars[4].name.length, 200);
  assert.ok(read.calendars[4].name.endsWith("…"));
  assert.equal(readCalendars({ status: 200, body: { calendarList: false, calendars: [{ id: "principal", summary: "P", primary: true, selected: true }] } }).calendarList, false);
  for (const bad of [{ status: 200, body: { calendarList: true } }, { status: 200, body: { calendars: [] } }, { status: 409, body: { error: "not_linked" } }, { error: "offline" }, null]) {
    assert.equal(readCalendars(bad), null, JSON.stringify(bad));
  }
});

test("readSavedSelection: the ids the server kept, or null", () => {
  assert.deepEqual(readSavedSelection({ status: 200, body: { ok: true, selected: ["principal", "sport"] } }), ["principal", "sport"]);
  assert.deepEqual(readSavedSelection({ status: 200, body: { ok: true, selected: [] } }), []);
  for (const bad of [{ status: 200, body: { ok: true } }, { status: 200, body: { ok: true, selected: [1] } }, { status: 200, body: { selected: ["a"] } }, { status: 400, body: { error: "bad_calendars" } }, { error: "timeout" }, null]) {
    assert.equal(readSavedSelection(bad), null, JSON.stringify(bad));
  }
});

test("toggleCalendar: tick adds, untick removes; the last ticked agenda cannot be unticked", () => {
  assert.deepEqual(toggleCalendar(["principal"], "sport", true), { selected: ["principal", "sport"] });
  assert.deepEqual(toggleCalendar(["principal", "sport"], "sport", true), { selected: ["principal", "sport"] }, "déjà coché : rien en double");
  assert.deepEqual(toggleCalendar(["principal", "sport"], "principal", false), { selected: ["sport"] });
  assert.deepEqual(toggleCalendar(["principal"], "principal", false), { refused: true, message: SETTINGS_TEXTS.keepOneCalendar });
  assert.deepEqual(toggleCalendar([], "sport", true), { selected: ["sport"] }, "un choix vide (ancienne donnée) se remplit");
  assert.deepEqual(toggleCalendar(["principal"], "sport", false), { selected: ["principal"] }, "décocher ce qui ne l'est pas ne change rien");
  const before = ["principal", "sport"];
  toggleCalendar(before, "principal", false);
  assert.deepEqual(before, ["principal", "sport"], "le choix reçu n'est jamais modifié sur place");
  assert.match(SETTINGS_TEXTS.keepOneCalendar, /^Garde au moins un agenda coché/);
});

test("linkChange: a 409 says the link changed elsewhere", () => {
  assert.equal(linkChange({ status: 409, body: { error: "needs_reconnect" } }), "reconnect");
  assert.equal(linkChange({ status: 409, body: { error: "not_linked" } }), "none");
  for (const other of [{ status: 409, body: {} }, { status: 200, body: {} }, { status: 503, body: { error: "google_unavailable" } }, { error: "offline" }, null]) {
    assert.equal(linkChange(other), null, JSON.stringify(other));
  }
});

test("calendarsMessage: neutral words for reading the list or saving a choice", () => {
  for (const purpose of ["list", "save"]) {
    assert.match(calendarsMessage({ error: "offline" }, purpose), /pas de réseau/i);
    assert.match(calendarsMessage({ error: "timeout" }, purpose), /ne répond pas/i);
    assert.match(calendarsMessage({ status: 503, body: { error: "google_unavailable" } }, purpose), /ne répond pas/i);
    assert.match(calendarsMessage({ status: 429, body: {}, retryAfter: "30" }, purpose), /1 min/);
    assert.equal(calendarsMessage({ status: 409, body: { error: "needs_reconnect" } }, purpose), SETTINGS_TEXTS.reconnect);
    assert.match(calendarsMessage({ status: 409, body: { error: "not_linked" } }, purpose), /plus lié/i);
  }
  assert.match(calendarsMessage({ status: 400, body: {} }, "list"), /liste.*réessaie/i);
  assert.match(calendarsMessage({ status: 400, body: { error: "bad_calendars" } }, "save"), /choix.*pas été enregistré.*réessaie/i);
  assert.match(calendarsMessage(null, "save"), /réessaie/i);
});

// --- Les textes des Réglages --------------------------------------------------------------------------

test("every new Settings text speaks to « tu », with no error word, no exclamation, no red word", () => {
  const replies = [{ status: 200, body: { linked: false, revoked: true } }, { status: 200, body: { linked: false, revoked: false } },
    { error: "offline" }, { error: "timeout" }, { status: 503, body: {} }, { status: 429, body: {}, retryAfter: "90" }, { status: 401, body: {} },
    { status: 409, body: { error: "not_linked" } }, { status: 409, body: { error: "needs_reconnect" } }, { status: 400, body: {} }, null];
  const texts = [
    ...Object.values(SETTINGS_TEXTS),
    ...SETTINGS_SEEN,
    ...replies.map(unlinkMessage),
    ...replies.flatMap((r) => [calendarsMessage(r, "list"), calendarsMessage(r, "save"), startResult(r).message]),
    linkMessage({ returned: "expired" }),
  ].filter((t) => typeof t === "string" && t !== "");
  assert.ok(Object.keys(SETTINGS_TEXTS).length >= 20);
  for (const text of texts) {
    assert.doesNotMatch(text, /\b(vous|votre|vos)\b/i, text);
    assert.doesNotMatch(text, /\b\w+ez\b/i, `forme en « -ez » : ${text}`);
    assert.doesNotMatch(text, /erreur|échec|!/i, text);
  }
  assert.ok(Object.isFrozen(SETTINGS_TEXTS));
});

// --- Pureté ---------------------------------------------------------------------------------------

test("agendaLogic.js is pure: no screen, no network, no storage, no hidden clock", () => {
  const source = readFileSync(new URL("./agendaLogic.js", import.meta.url), "utf8")
    .split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
  for (const forbidden of [/new Date\(\s*\)/, /Date\.now/, /\bfetch\b/, /\bXMLHttpRequest\b/, /indexedDB/, /localStorage/, /sessionStorage/, /\bdocument\b/, /\bwindow\b/, /\bnavigator\b/, /\bsetTimeout\b/, /\bimport\s*\(/, /\bcaches\b/]) {
    assert.doesNotMatch(source, forbidden);
  }
  assert.doesNotMatch(source, /Intl\.DateTimeFormat\(\s*\)\.resolvedOptions/, "le fuseau arrive en paramètre");
});
