// FAUSSE fonction serveur « agenda » (Edge Function du plan P1) et FAUX écran
// d'accord Google, servis par le faux Supabase (fakeSupabase.js). Rien ne part
// vers Google : le banc ne fait qu'imiter ce que la vraie fonction répondra.
//
// CONTRAT D'ÉCHANGE (la vraie fonction et l'app devront le suivre) :
//   POST /functions/v1/agenda, en-tête Authorization: Bearer <jeton de session>,
//   corps JSON { action, ... }. Sans session d'utilisateur : 401 { error: "unauthorized" }.
//   - start                       -> 200 { url } : lien vers l'écran d'accord Google,
//                                    avec un state à usage unique (10 min, lié au compte).
//   - finish { code, state }      -> 200 { linked: true, status: "active", calendarList }
//                                    calendarList = false si la case « liste des
//                                    agendas » a été décochée (agenda principal seul).
//                                    400 { error } : "bad_state" (inconnu, déjà utilisé,
//                                    autre compte), "state_expired", "bad_code",
//                                    "events_scope_refused" (case « événements » décochée).
//   - status                      -> 200 { linked: false }
//                                    ou { linked: true, status, calendarList, selected: [id] }
//                                    Ce que sait la base, rien d'autre : JAMAIS de demande
//                                    à Google, donc jamais google_unavailable. Pas de noms
//                                    d'agendas (Réglages : « N agendas choisis »).
//                                    « needs_reconnect » : connu après une lecture qui a
//                                    trouvé le lien mort ; le choix est gardé.
//   - calendars (sans selected)   -> 200 { calendarList, calendars: [{ id, summary, primary,
//                                    selected }] } : écran « Choix des agendas », seul appel
//                                    qui lit les noms chez Google.
//   - calendars { selected: [id] }-> 200 { ok: true, selected } (identifiants inconnus
//                                    ignorés) ; 400 { error: "bad_calendars" }.
//     Les deux formes : 409 { error: "not_linked" } ou { error: "needs_reconnect" },
//     503 { error: "google_unavailable" }.
//   - events { localDate, timeZone } -> 200 { linked: false }
//                                    ou { linked: true, status: "needs_reconnect" }
//                                    ou { linked: true, status: "active", fetchedAt,
//                                         days: { [localDate]: [...], [lendemain]: [...] } }
//                                    chaque événement : { id, calendarId, start, end, title }
//                                    ("HH:MM"), triés par heure de début, agendas choisis
//                                    seulement. 400 { error: "bad_date" } hors de
//                                    « hier à demain » autour du jour du serveur.
//   - unlink                      -> 200 { linked: false, revoked } : tout est oublié côté
//                                    serveur. revoked = false : Google n'a pas confirmé la
//                                    révocation (l'accès peut rester listé dans le compte
//                                    Google, l'app peut conseiller de l'y retirer).
//   - autre action                -> 400 { error: "bad_action" }.
//   - trop d'appels               -> 429 { error: "too_many_requests" }, avec l'en-tête
//                                    Retry-After: <secondes>. Deux limites par compte :
//                                    une lecture (events, compte lié et actif) par minute,
//                                    5 liaisons (start) par heure. L'app affiche sa copie
//                                    ou, sans copie, un message neutre (jamais rouge), sans
//                                    réessayer en rafale.
//   - panne                       -> 503 { error: "google_unavailable" } (Google ne répond
//                                    pas ou se dit débordé), 500 { error: "server_error" }
//                                    (panne de la fonction), 503 { error: "auth_unavailable" }
//                                    (la session n'a pas pu être vérifiée : ce n'est PAS un
//                                    401) : même affichage que pour 429.
//   - refus avant toute action    -> 405 { error: "method_not_allowed" } (autre que POST),
//                                    403 { error: "forbidden_origin" } (page d'un autre
//                                    site), 400 { error: "bad_request" } (corps illisible).
// Au premier lien, seul l'agenda principal est choisi. À la reconnexion, le
// choix est gardé pour les agendas qui existent encore.
//
// Faux écran d'accord : GET <faux Google>/o/oauth2/v2/auth?…&redirect_uri=…&state=…
// -> 302 vers la page de retour de l'app, selon le mode d'accord (fakeGoogle.js).
// Une adresse de retour autre que <app>/agenda-retour.html est refusée (400).
import { randomBytes } from "node:crypto";
import {
  AGENDA_RETURN_PATH, GOOGLE_AUTH_PATH, SCOPE_EVENTS, SCOPE_LIST, CONSENT_MODES, consentRedirect, grantedScopes,
} from "./fakeGoogle.js";

export const AGENDA_PATH = "/functions/v1/agenda";
// Pannes de la fonction seule (le reste du faux Supabase continue de répondre) :
//   online : normal ; error : 500 ; hang : aucune réponse ; down : connexion coupée.
// Réseau lent : setDelay(ms). Hors-ligne de la PAGE : page.setOffline (chrome.js).
export const AGENDA_MODES = ["online", "error", "hang", "down"];
// Actions que la vraie fonction limite (réponse 429) : voir setRateLimit.
export const LIMITED_ACTIONS = ["events", "start"];
export const DEFAULT_CALENDARS = [
  { id: "principal", summary: "Agenda principal", primary: true },
  { id: "sport", summary: "Sport", primary: false },
];
const STATE_TTL_MS = 10 * 60 * 1000;
const ACTIONS = new Set(["start", "finish", "status", "calendars", "events", "unlink"]);

const token = () => randomBytes(16).toString("hex");
const pad = (n) => String(n).padStart(2, "0");
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const DATE = /^\d{4}-\d\d-\d\d$/;
function addDays(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  return localDate(new Date(y, m - 1, d + days));
}
function daysBetween(a, b) {
  const utc = (s) => { const [y, m, d] = s.split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((utc(a) - utc(b)) / 86400000);
}

// appOrigin, googleOrigin : fonctions (les ports ne sont connus qu'après l'écoute).
export function createFakeAgenda({ appOrigin, googleOrigin }) {
  let mode = "online";
  let delayMs = 0;
  let consentMode = "full";
  let revocationFails = false;
  const limits = new Map();      // action -> secondes d'attente annoncées (Retry-After)
  const states = new Map();      // state -> { userId, expiresAt, used }
  const codes = new Map();       // code -> { state, scopes, used }
  const connections = new Map(); // userId -> { status, calendarList, calendars, selected: Set }
  const events = new Map();      // userId -> [{ id, calendarId, day: 0|1, start, end, title }]
  const calls = [];              // { action, userId, at } : chaque appel reçu, réponse ou non
  const googleHits = [];         // { path, params } : chaque passage par le faux écran d'accord

  const returnUrl = () => `${appOrigin()}${AGENDA_RETURN_PATH}`;

  function link(userId, { calendarList = true, calendars = DEFAULT_CALENDARS, selected } = {}) {
    const list = calendarList ? calendars.map((c) => ({ ...c })) : calendars.filter((c) => c.primary).map((c) => ({ ...c }));
    const previous = connections.get(userId);
    const wanted = selected ?? (previous ? [...previous.selected] : list.filter((c) => c.primary).map((c) => c.id));
    const ids = new Set(list.map((c) => c.id));
    connections.set(userId, { status: "active", calendarList, calendars: list, selected: new Set(wanted.filter((id) => ids.has(id))) });
  }

  function statusOf(userId) {
    const c = connections.get(userId);
    if (!c) return { linked: false };
    return { linked: true, status: c.status, calendarList: c.calendarList, selected: [...c.selected] };
  }

  function calendarListOf(c) {
    return {
      calendarList: c.calendarList,
      calendars: c.calendars.map((cal) => ({ id: cal.id, summary: cal.summary, primary: cal.primary, selected: c.selected.has(cal.id) })),
    };
  }

  const tooMany = (action) => [429, { error: "too_many_requests" }, { "retry-after": String(limits.get(action)) }];

  function eventsOf(userId, day0) {
    const c = connections.get(userId);
    const mine = (events.get(userId) ?? []).filter((e) => c.selected.has(e.calendarId));
    const dayList = (n) => mine.filter((e) => e.day === n)
      .sort((a, b) => a.start.localeCompare(b.start))
      .map(({ id, calendarId, start, end, title }) => ({ id, calendarId, start, end, title }));
    return { [day0]: dayList(0), [addDays(day0, 1)]: dayList(1) };
  }

  function act(action, body, userId) {
    switch (action) {
      case "start": {
        if (limits.has("start")) return tooMany("start");
        const state = randomBytes(32).toString("base64url"); // comme le vrai serveur (newState) : 43 caractères
        states.set(state, { userId, expiresAt: Date.now() + STATE_TTL_MS, used: false });
        const url = new URL(`${googleOrigin()}${GOOGLE_AUTH_PATH}`);
        url.search = new URLSearchParams({
          client_id: "client-du-banc", redirect_uri: returnUrl(), response_type: "code",
          // Mêmes paramètres que le vrai fournisseur (googleProvider.js, qui le vérifie).
          // Pas de include_granted_scopes : le jeton ne couvre que ce qui est coché cette fois.
          scope: [SCOPE_LIST, SCOPE_EVENTS].join(" "), access_type: "offline", prompt: "consent", state,
        }).toString();
        return [200, { url: url.href }];
      }
      case "finish": {
        const entry = states.get(body?.state);
        if (!entry || entry.used || entry.userId !== userId) return [400, { error: "bad_state" }];
        entry.used = true;
        if (entry.expiresAt < Date.now()) return [400, { error: "state_expired" }];
        const granted = codes.get(body?.code);
        if (!granted || granted.used || granted.state !== body.state) return [400, { error: "bad_code" }];
        granted.used = true;
        if (!granted.scopes.includes(SCOPE_EVENTS)) return [400, { error: "events_scope_refused" }];
        const calendarList = granted.scopes.includes(SCOPE_LIST);
        link(userId, { calendarList });
        return [200, { linked: true, status: "active", calendarList }];
      }
      case "status":
        return [200, statusOf(userId)];
      case "calendars": {
        const c = connections.get(userId);
        if (!c) return [409, { error: "not_linked" }];
        if (c.status !== "active") return [409, { error: "needs_reconnect" }];
        if (!Object.hasOwn(body ?? {}, "selected")) return [200, calendarListOf(c)];
        if (!Array.isArray(body?.selected) || !body.selected.every((id) => typeof id === "string")) return [400, { error: "bad_calendars" }];
        const ids = new Set(c.calendars.map((cal) => cal.id));
        c.selected = new Set(body.selected.filter((id) => ids.has(id)));
        return [200, { ok: true, selected: [...c.selected] }];
      }
      case "events": {
        const day0 = body?.localDate;
        if (typeof day0 !== "string" || !DATE.test(day0) || Math.abs(daysBetween(day0, localDate(new Date()))) > 1) return [400, { error: "bad_date" }];
        const c = connections.get(userId);
        if (!c) return [200, { linked: false }];
        if (c.status !== "active") return [200, { linked: true, status: c.status }];
        if (limits.has("events")) return tooMany("events");
        return [200, { linked: true, status: "active", fetchedAt: new Date().toISOString(), days: eventsOf(userId, day0) }];
      }
      case "unlink": {
        // Seul un jeton encore vivant peut rester chez Google sans confirmation.
        const revoked = !(revocationFails && connections.get(userId)?.status === "active");
        connections.delete(userId);
        for (const [state, entry] of states) if (entry.userId === userId) states.delete(state);
        return [200, { linked: false, revoked }];
      }
      default:
        return [400, { error: "bad_action" }];
    }
  }

  // Appel de la fonction. `send(status, body, headers)` répond en JSON.
  async function handleFunction(req, body, userId, send) {
    const action = typeof body?.action === "string" ? body.action : null;
    calls.push({ action, userId: userId ?? null, at: Date.now() });
    if (mode === "down") return req.socket.destroy();
    if (mode === "hang") return undefined;
    if (delayMs > 0) await new Promise((ok) => setTimeout(ok, delayMs));
    if (mode === "error") return send(500, { error: "server_error" });
    if (req.method !== "POST") return send(405, { error: "method_not_allowed" });
    if (!userId) return send(401, { error: "unauthorized" });
    if (!ACTIONS.has(action)) return send(400, { error: "bad_action" });
    const [status, answer, headers] = act(action, body, userId);
    return send(status, answer, headers);
  }

  // Faux écran d'accord. Renvoie false si l'adresse n'est pas la sienne.
  function handleGoogle(req, url, res) {
    if (req.method !== "GET" || url.pathname !== GOOGLE_AUTH_PATH) return false;
    googleHits.push({ path: url.pathname, params: Object.fromEntries(url.searchParams) });
    const redirectUri = url.searchParams.get("redirect_uri");
    if (redirectUri !== returnUrl() || url.searchParams.get("response_type") !== "code" || !url.searchParams.get("state")) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("faux Google : redirect_uri_mismatch ou demande incomplète");
      return true;
    }
    const code = token();
    const state = url.searchParams.get("state");
    codes.set(code, { state, scopes: grantedScopes(consentMode), used: false });
    res.writeHead(302, { location: consentRedirect({ mode: consentMode, redirectUri, state, code }), "cache-control": "no-store" });
    res.end();
    return true;
  }

  const control = {
    get calls() { return calls; },
    callsOf: (action) => calls.filter((c) => c.action === action),
    googleHits,
    setMode(next) {
      if (!AGENDA_MODES.includes(next)) throw new Error(`fausse fonction agenda : mode inconnu « ${next} »`);
      mode = next;
    },
    setDelay(ms) { delayMs = ms; },
    setConsent(next) {
      if (!CONSENT_MODES.includes(next)) throw new Error(`faux Google : mode d'accord inconnu « ${next} »`);
      consentMode = next;
    },
    // Lien déjà fait côté serveur (comme depuis un autre appareil).
    link,
    // events : [{ id, calendarId, day: 0 (jour demandé) | 1 (lendemain), start, end, title }]
    setEvents(userId, list) { events.set(userId, list.map((e) => ({ ...e }))); },
    // Jeton de reconnexion mort (invalid_grant chez Google) : « à reconnecter ».
    killToken(userId) {
      const c = connections.get(userId);
      if (c) c.status = "needs_reconnect";
    },
    expireStates() { for (const entry of states.values()) entry.expiresAt = 0; },
    // Limite atteinte : « events » (compte lié et actif) ou « start » répond 429 avec
    // Retry-After: seconds, jusqu'à setRateLimit(action, null). La fausse fonction ne
    // compte pas les appels elle-même : les scénarios relisent plusieurs fois par minute.
    setRateLimit(action, seconds) {
      if (!LIMITED_ACTIONS.includes(action)) throw new Error(`fausse fonction agenda : action sans limite « ${action} »`);
      if (seconds === null) return void limits.delete(action);
      if (!Number.isInteger(seconds) || seconds < 1) throw new Error("fausse fonction agenda : Retry-After en secondes entières (1 ou plus)");
      limits.set(action, seconds);
    },
    // Google ne confirme pas la révocation au prochain « Délier » (revoked: false).
    failRevocation(on = true) { revocationFails = on; },
    connection(userId) {
      const c = connections.get(userId);
      return c ? { ...c, selected: [...c.selected] } : null;
    },
    reset() {
      mode = "online"; delayMs = 0; consentMode = "full"; revocationFails = false;
      for (const m of [states, codes, connections, events, limits]) m.clear();
      calls.length = 0; googleHits.length = 0;
    },
  };

  return { handleFunction, handleGoogle, control };
}
