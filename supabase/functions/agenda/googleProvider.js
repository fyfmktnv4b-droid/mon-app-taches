// Fournisseur Google de la fonction « agenda » : construit les demandes à
// Google et lit ses réponses. Il n'a PAS de réseau à lui : `fetchFn` est donné
// par l'appelant (index.ts donne le vrai, les tests un faux Google).
//
// Vérifié dans la documentation officielle de Google le 16 novembre 2026 :
//   - écran d'accord : access_type=offline (« return a refresh token and an
//     access token the first time »), prompt=consent (« Prompt the user for
//     consent ») — developers.google.com/identity/protocols/oauth2/web-server ;
//   - échange du code et renouvellement : POST sur l'adresse « token », corps
//     en formulaire ; la réponse porte `scope`, les droits réellement accordés
//     (même page, et .../oauth2/native-app pour le renouvellement) ;
//   - révocation : adresse « revoke », 200 si c'est fait, 400 sinon
//     (.../oauth2/native-app, « Token revocation ») ;
//   - événements : singleEvents, orderBy=startTime, timeMin, timeMax,
//     maxAttendees, maxResults, pageToken
//     (developers.google.com/workspace/calendar/api/v3/reference/events/list) ;
//     le paramètre eventTypes (relu le 17 novembre 2026, même page : « Event
//     types to return », « If unset, returns all event types ») n'est PAS
//     envoyé : on reçoit tous les types, et le tri se fait sur le champ
//     eventType de chaque événement (EXCLUDED_EVENT_TYPES, agendaServerLogic.js) ;
//   - sélection de champs `fields`
//     (developers.google.com/workspace/calendar/api/guides/performance) ;
//   - erreurs de quota : 403 ou 429, raisons rateLimitExceeded,
//     userRateLimitExceeded, quotaExceeded (.../calendar/api/guides/errors).
//
// Règles :
//   - trois hôtes Google seulement, toujours en https, aucune redirection suivie ;
//   - les jetons et le secret du client ne vont jamais dans une adresse :
//     en-tête Authorization ou corps de la demande ;
//   - on ne demande à Google que les champs utiles : ni description, ni lieu,
//     ni adresses des invités ;
//   - un budget de temps de `budgetMs` (5 s) pour TOUT ce que demande un même
//     appel de la fonction : withBudget() rend les mêmes méthodes, qui
//     partagent une seule échéance (jeton, puis événements, pages comprises).
//     Une demande en cours est coupée à l'échéance ; après, plus rien n'est
//     envoyé. But : rester sous les 6 s où l'app abandonne ; la base et la
//     vérification de la session s'ajoutent à ces 5 s (temps non mesuré).
//     Appelée directement (sans withBudget), chaque méthode a son propre budget ;
//   - une erreur ne porte qu'une sorte (kind), un code HTTP et une raison
//     courte : jamais un jeton, jamais le texte renvoyé par Google.
import { REQUESTED_SCOPES } from "./agendaServerLogic.js";

export const GOOGLE_AUTH_ORIGIN = "https://accounts.google.com";
export const GOOGLE_AUTH_URL = `${GOOGLE_AUTH_ORIGIN}/o/oauth2/v2/auth`;
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";
export const GOOGLE_BUDGET_MS = 5000;

const CALENDAR_PAGES = 4;
const EVENT_PAGES = 2;
const PAGE_SIZE = "250";
const CALENDAR_FIELDS = "items(id,summary,summaryOverride,primary,deleted),nextPageToken";
// eventType : lu par dayEvents pour écarter les types de EXCLUDED_EVENT_TYPES.
const EVENT_FIELDS = "items(id,status,eventType,summary,start(date,dateTime),end(date,dateTime),attendees(self,responseStatus)),nextPageToken";
const ISO_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

// kind :
//   invalid_grant, unauthorized -> le lien est mort : « à reconnecter » ;
//   rate_limited, unavailable, timeout, network -> passager : réessayer plus tard ;
//   not_found (agenda disparu), forbidden, rejected, config (nos réglages),
//   bad_response, no_refresh_token, bad_request (demande jamais envoyée).
export class GoogleError extends Error {
  constructor(endpoint, kind, { httpStatus = null, reason = null } = {}) {
    super(`google ${endpoint} : ${kind}`);
    this.name = "GoogleError";
    this.kind = kind;
    this.httpStatus = httpStatus;
    this.reason = reason;
  }
}

export const needsReconnect = (kind) => kind === "invalid_grant" || kind === "unauthorized";
export const isTemporary = (kind) => ["rate_limited", "unavailable", "timeout", "network"].includes(kind);

const shortReason = (value) => (typeof value === "string" && /^[A-Za-z_]{1,40}$/.test(value) ? value : null);
const QUOTA_REASONS = ["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"];
const CONFIG_REASONS = ["invalid_client", "unauthorized_client", "redirect_uri_mismatch"];

// endpoint : "token", "revoke" ou "api". body : le JSON lu, s'il y en a un.
export function classifyGoogleFailure({ endpoint, status, body }) {
  const reason = endpoint === "api" ? shortReason(body?.error?.errors?.[0]?.reason) : shortReason(body?.error);
  const as = (kind) => ({ kind, reason });
  if (status === 429) return as("rate_limited");
  if (status >= 500) return as("unavailable");
  if (endpoint !== "api") {
    if (reason === "invalid_grant") return as("invalid_grant");
    if (CONFIG_REASONS.includes(reason)) return as("config");
    return as("rejected");
  }
  if (status === 401) return as("unauthorized");
  if (status === 403) return as(QUOTA_REASONS.includes(reason) ? "rate_limited" : "forbidden");
  if (status === 404 || status === 410) return as("not_found");
  return as("rejected");
}

const filled = (value, max) => typeof value === "string" && value !== "" && value.length <= max;
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// L'heure et les minuteurs : les vrais, sauf dans les tests (horloge simulée).
const REAL_CLOCK = Object.freeze({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
});

export function createGoogleProvider({ clientId, clientSecret, redirectUri, fetchFn, budgetMs = GOOGLE_BUDGET_MS, clock = REAL_CLOCK }) {
  if (typeof fetchFn !== "function") throw new Error("googleProvider : fetchFn manquant");
  if (!filled(clientId, 512)) throw new Error("googleProvider : clientId manquant");
  if (!filled(clientSecret, 512)) throw new Error("googleProvider : clientSecret manquant");
  let returnUrl = null;
  try {
    returnUrl = new URL(redirectUri);
  } catch {
    // traité juste dessous
  }
  if (returnUrl?.protocol !== "https:") throw new Error("googleProvider : redirectUri doit être une adresse https");

  // Une demande, coupée à l'échéance du budget `budget` ({ deadline, spent })
  // même si le réseau n'obéit pas au signal d'arrêt. Échéance passée, ou une
  // demande du même budget déjà coupée (`spent`) : rien n'est envoyé. `spent`
  // compte car un minuteur peut partir ~1 ms avant que l'horloge n'atteigne
  // l'échéance. Retourne { status, text }.
  async function call(endpoint, url, init, budget) {
    const timeoutMs = budget.deadline - clock.now();
    if (budget.spent || !(timeoutMs > 0)) throw new GoogleError(endpoint, "timeout");
    const controller = new AbortController();
    let timer;
    const limit = new Promise((_, refuse) => {
      timer = clock.setTimeout(() => {
        budget.spent = true;
        controller.abort();
        refuse(new GoogleError(endpoint, "timeout"));
      }, timeoutMs);
    });
    const work = (async () => {
      const response = await fetchFn(url, { ...init, redirect: "error", signal: controller.signal });
      return { status: response.status, text: await response.text() };
    })();
    try {
      return await Promise.race([work, limit]);
    } catch (err) {
      if (err instanceof GoogleError) throw err;
      // Sans l'erreur d'origine : son message peut citer l'adresse ou un jeton.
      throw new GoogleError(endpoint, controller.signal.aborted ? "timeout" : "network");
    } finally {
      clock.clearTimeout(timer);
    }
  }

  const failure = (endpoint, status, text) => {
    const { kind, reason } = classifyGoogleFailure({ endpoint, status, body: parseJson(text) });
    return new GoogleError(endpoint, kind, { httpStatus: status, reason });
  };

  const postForm = (endpoint, url, fields, budget) => call(endpoint, url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  }, budget);

  async function tokenRequest(fields, budget) {
    const { status, text } = await postForm("token", GOOGLE_TOKEN_URL, { client_id: clientId, client_secret: clientSecret, ...fields }, budget);
    if (status !== 200) throw failure("token", status, text);
    const body = parseJson(text);
    if (!body || typeof body !== "object" || !filled(body.access_token, 4096)) throw new GoogleError("token", "bad_response", { httpStatus: status });
    return body;
  }

  async function apiGet(path, query, accessToken, budget) {
    if (!filled(accessToken, 4096)) throw new GoogleError("api", "bad_request");
    const { status, text } = await call("api", `${GOOGLE_CALENDAR_API}${path}?${new URLSearchParams(query)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}` },
    }, budget);
    if (status !== 200) throw failure("api", status, text);
    const body = parseJson(text);
    const itemsOk = body && typeof body === "object" && (body.items === undefined || Array.isArray(body.items));
    if (!itemsOk) throw new GoogleError("api", "bad_response", { httpStatus: status });
    return { items: body.items ?? [], nextPageToken: filled(body.nextPageToken, 2048) ? body.nextPageToken : null };
  }

  // Lit jusqu'à `pages` pages. truncated : il en restait.
  async function readPages(path, query, accessToken, pages, budget) {
    const items = [];
    let pageToken = null;
    for (let page = 0; page < pages; page++) {
      const answer = await apiGet(path, pageToken ? { ...query, pageToken } : query, accessToken, budget);
      items.push(...answer.items);
      pageToken = answer.nextPageToken;
      if (!pageToken) break;
    }
    return { items, truncated: pageToken !== null };
  }

  // Lien vers l'écran d'accord. Le secret du client n'y figure pas.
  function authUrl(state) {
    const url = new URL(GOOGLE_AUTH_URL);
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: "code",
      scope: REQUESTED_SCOPES.join(" "), access_type: "offline", prompt: "consent", state,
    }).toString();
    return url.href;
  }

  // Les méthodes qui parlent à Google. `budgetOf()` donne le budget à
  // respecter ({ deadline, spent }) : partagé (withBudget) ou neuf à chaque méthode.
  const methods = (budgetOf) => ({
    authUrl,

    // Code rapporté par l'app -> jetons. `scope` : droits réellement accordés.
    async exchangeCode(code) {
      if (!filled(code, 2048)) throw new GoogleError("token", "bad_request");
      const body = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri }, budgetOf());
      if (!filled(body.refresh_token, 2048)) throw new GoogleError("token", "no_refresh_token", { httpStatus: 200 });
      if (typeof body.scope !== "string") throw new GoogleError("token", "bad_response", { httpStatus: 200 });
      return { accessToken: body.access_token, refreshToken: body.refresh_token, scope: body.scope };
    },

    // Jeton de reconnexion -> jeton d'accès (valable environ une heure).
    async refreshAccessToken(refreshToken) {
      if (!filled(refreshToken, 2048)) throw new GoogleError("token", "bad_request");
      const body = await tokenRequest({ refresh_token: refreshToken, grant_type: "refresh_token" }, budgetOf());
      return { accessToken: body.access_token, scope: typeof body.scope === "string" ? body.scope : null };
    },

    // Liste brute des agendas (à passer à normalizeCalendars).
    async listCalendars(accessToken) {
      const { items } = await readPages("/users/me/calendarList", { maxResults: PAGE_SIZE, fields: CALENDAR_FIELDS }, accessToken, CALENDAR_PAGES, budgetOf());
      return items;
    },

    // Événements bruts d'un agenda entre deux instants (à passer à dayEvents).
    async listEvents(accessToken, calendarId, window) {
      const { timeMin, timeMax } = window ?? {};
      const windowOk = typeof timeMin === "string" && typeof timeMax === "string"
        && ISO_INSTANT.test(timeMin) && ISO_INSTANT.test(timeMax) && Date.parse(timeMin) < Date.parse(timeMax);
      if (!filled(calendarId, 256) || !windowOk) throw new GoogleError("api", "bad_request");
      return readPages(`/calendars/${encodeURIComponent(calendarId)}/events`, {
        singleEvents: "true", orderBy: "startTime", timeMin, timeMax, maxAttendees: "1", maxResults: PAGE_SIZE, fields: EVENT_FIELDS,
      }, accessToken, EVENT_PAGES, budgetOf());
    },

    // true seulement si Google confirme (200). 400 : false. Le reste : erreur.
    async revoke(token) {
      if (!filled(token, 4096)) throw new GoogleError("revoke", "bad_request");
      const { status, text } = await postForm("revoke", GOOGLE_REVOKE_URL, { token }, budgetOf());
      if (status === 200) return true;
      if (status === 400) return false;
      throw failure("revoke", status, text);
    },
  });

  return {
    ...methods(() => ({ deadline: clock.now() + budgetMs, spent: false })),
    // Les mêmes méthodes, avec UN budget pour toutes : budgetMs à partir de
    // maintenant. agendaHandler.js en prend un par appel de la fonction.
    withBudget() {
      const budget = { deadline: clock.now() + budgetMs, spent: false };
      return methods(() => budget);
    },
  };
}
