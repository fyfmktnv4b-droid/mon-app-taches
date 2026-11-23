// Cœur de la fonction « agenda » : reçoit une demande HTTP, répond. Tout ce
// dont il a besoin lui est fourni par index.ts (vérification de la session,
// base, fournisseur Google, clés, horloge, journal) : il n'a ni réseau, ni
// base, ni réglage à lui, et tourne donc à l'identique dans les tests.
// Le contrat d'échange avec l'app est écrit en tête de
// scripts/bench/fakeAgenda.js.
//
// Ordre des contrôles, du moins coûteux au plus coûteux :
//   1. CORS : seule la page de l'app (appOrigin) reçoit une permission ; la
//      page d'un autre site est refusée avant tout (403). Un appel sans en-tête
//      Origin (pas un navigateur) est traité : seule la session protège.
//   2. POST seulement.
//   3. Session : le jeton « Bearer » est vérifié ICI par getClaims, puis ses
//      informations sont relues (compte connecté, pas anonyme, pas expiré). La
//      clé publique de l'app seule ne passe pas, quoi que laisse passer la
//      passerelle de Supabase (verify_jwt).
//   4. Corps JSON, action connue.
//   5. L'action, dans les limites : une lecture par minute, 5 liaisons par heure.
//
// Rien de secret ne sort : les réponses ne portent que ce que dit le contrat,
// les erreurs un code court, et les journaux passent tous par logLine (liste
// fermée de champs, jamais le texte d'une erreur).
import {
  ACTIONS, MAX_SELECTED_CALENDARS, READ_INTERVAL_MS, SCOPE_LIST,
  calendarsWithSelection, checkClaimedState, cleanSelection, dateProblem, dayEvents, dayWindow, hashState, isPlausibleState,
  linkAllowed, logLine, newState, normalizeCalendars, pruneSelection, readAllowed, readGrantedScopes, selectionAfterLink, unlinkFlow,
} from "./agendaServerLogic.js";
import { GoogleError, needsReconnect } from "./googleProvider.js";
import { decryptToken, encryptToken, needsReencrypt } from "./tokenCrypto.js";

export const MAX_BODY_BYTES = 64 * 1024;
// En-têtes que la bibliothèque Supabase de l'app peut envoyer (liste donnée par
// supabase.com/docs/guides/functions/cors pour supabase-js 2.112.3 et suivants).
export const ALLOWED_REQUEST_HEADERS = "authorization, x-client-info, apikey, content-type, x-retry-count, traceparent, tracestate, baggage";

const MAX_TOKEN_LENGTH = 8192;
const MAX_CODE_LENGTH = 2048;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const READ_BATCH = 10; // agendas lus en même temps chez Google
const RECONNECT = Symbol("à reconnecter");

// ---------------------------------------------------------------------------
// Réglages (secrets de la fonction). Une valeur manquante arrête la fonction
// avec un code court ; la valeur elle-même n'est jamais reprise.
// ---------------------------------------------------------------------------

export class ConfigError extends Error {
  constructor(code) {
    super(`agenda, réglage : ${code}`);
    this.name = "ConfigError";
    this.kind = "config";
    this.code = code;
  }
}

export function readConfig(env) {
  const need = (name, code) => {
    const value = env?.[name];
    if (typeof value !== "string" || value.trim() === "") throw new ConfigError(code);
    return value;
  };
  const config = {
    supabaseUrl: need("SUPABASE_URL", "missing_supabase_url"),
    serviceKey: need("SUPABASE_SERVICE_ROLE_KEY", "missing_service_key"),
    googleClientId: need("GOOGLE_CLIENT_ID", "missing_google_client_id"),
    googleClientSecret: need("GOOGLE_CLIENT_SECRET", "missing_google_client_secret"),
  };
  // Page de retour de l'app : la même adresse, au caractère près, que celle
  // déclarée dans la console Google.
  let page = null;
  try {
    page = new URL(env.AGENDA_REDIRECT_URI);
  } catch {
    // traité juste dessous
  }
  const pageOk = page !== null && page.protocol === "https:" && page.pathname.endsWith("/agenda-retour.html")
    && page.search === "" && page.hash === "" && page.username === "" && page.href === env.AGENDA_REDIRECT_URI;
  if (!pageOk) throw new ConfigError("bad_redirect_uri");
  // Une seule page a le droit d'appeler la fonction : celle de l'app. Son
  // adresse doit être exactement l'origine de la page de retour.
  if (env.APP_ORIGIN !== page.origin) throw new ConfigError("bad_app_origin");
  return { ...config, redirectUri: page.href, appOrigin: page.origin };
}

// ---------------------------------------------------------------------------
// Session. `result` : ce que rend supabase.auth.getClaims(jeton), qui a vérifié
// la signature du jeton. On relit ici ses informations (claims) : seul un
// compte connecté passe. Une panne de la vérification n'est ni un refus ni un
// accord : « auth_unavailable ».
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function readSession(result, now) {
  const refused = { problem: "unauthorized" };
  if (!result || typeof result !== "object") return refused;
  if (result.error) {
    const status = result.error.status;
    const temporary = result.error.name === "AuthRetryableFetchError" || (typeof status === "number" && (status === 0 || status >= 500));
    return temporary ? { problem: "auth_unavailable" } : refused;
  }
  const claims = result.data?.claims;
  if (!claims || typeof claims !== "object") return refused;
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const signedIn = typeof claims.sub === "string" && UUID.test(claims.sub)
    && claims.role === "authenticated" && audience.includes("authenticated")
    && claims.is_anonymous !== true
    && Number.isFinite(claims.exp) && claims.exp * 1000 > now.getTime();
  return signedIn ? { userId: claims.sub } : refused;
}

// ---------------------------------------------------------------------------
// Réponses
// ---------------------------------------------------------------------------

// log : champs de journal (liste fermée de logLine). outcome : « ok » par défaut.
const ok = (body, log = {}) => ({ status: 200, body, log });
const fail = (status, error, { headers, log } = {}) => ({ status, body: { error }, headers, log });
const tooMany = (seconds) => fail(429, "too_many_requests", { headers: { "retry-after": String(seconds) }, log: { retryAfter: seconds } });

function send(result, cors) {
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors, ...(result.headers ?? {}) },
  });
}

// Une erreur inattendue devient une réponse courte. Seuls une sorte et, pour
// Google, la raison courte vont au journal.
function failure(err) {
  if (err instanceof GoogleError) {
    const log = { kind: err.kind, reason: err.reason };
    // « config » : Google refuse NOS réglages (client, adresse de retour).
    return err.kind === "config" ? fail(500, "server_error", { log }) : fail(503, "google_unavailable", { log });
  }
  if (err?.name === "TokenCryptoError") return fail(500, "server_error", { log: { kind: err.code } });
  if (err?.kind === "store") return fail(500, "server_error", { log: { kind: "store", reason: err.operation } });
  return fail(500, "server_error", { log: { kind: "unexpected" } });
}

// ---------------------------------------------------------------------------

export function createAgendaHandler({ appOrigin, getClaims, store, provider, keyring, now, log }) {
  const note = (event, fields) => {
    try {
      log(logLine(event, fields));
    } catch {
      // Un journal en panne ne doit rien empêcher.
    }
  };

  const hasListRight = (row) => Array.isArray(row.granted_scopes) && row.granted_scopes.includes(SCOPE_LIST);
  const isActive = (row) => row.status === "active" && typeof row.refresh_token_enc === "string" && row.refresh_token_enc !== "";
  const chosen = (row) => (Array.isArray(row.selected_calendars) ? row.selected_calendars : [])
    .filter((id) => typeof id === "string" && id !== "").slice(0, MAX_SELECTED_CALENDARS);

  // `google` : le fournisseur avec le budget de temps de CET appel (withBudget).
  async function revokeQuietly(google, token, userId, action) {
    try {
      await google.revoke(token);
    } catch (err) {
      note("agenda_revoke", { action, userId, outcome: "revoke_failed", kind: err?.kind });
    }
  }

  // Déchiffre le jeton de reconnexion, demande un jeton d'accès à Google, puis
  // fait `work(jeton d'accès)`. Si Google dit que le lien est mort, la ligne
  // passe « à reconnecter » (jeton effacé) et RECONNECT est rendu.
  async function withAccess(google, userId, row, action, work) {
    const owner = { userId };
    const refreshToken = await decryptToken(keyring, row.refresh_token_enc, row.key_version, owner);
    if (needsReencrypt(keyring, row.key_version)) {
      // Changement de clé : le même jeton est rangé de nouveau, chiffré avec la clé courante.
      try {
        const { enc, keyVersion } = await encryptToken(keyring, refreshToken, owner);
        await store.saveToken({ userId, previousKeyVersion: row.key_version, refreshTokenEnc: enc, keyVersion });
        note("agenda_key", { action, userId, outcome: "reencrypted", keyVersion });
      } catch (err) {
        note("agenda_key", { action, userId, outcome: "reencrypt_failed", kind: err?.kind ?? err?.code });
      }
    }
    try {
      const { accessToken } = await google.refreshAccessToken(refreshToken);
      return await work(accessToken);
    } catch (err) {
      if (!(err instanceof GoogleError) || !needsReconnect(err.kind)) throw err;
      await store.markNeedsReconnect(userId);
      note("agenda_link", { action, userId, outcome: "needs_reconnect", kind: err.kind });
      return RECONNECT;
    }
  }

  // Agendas du compte, lus chez Google à l'instant (jamais rangés en base).
  // Sans le droit « liste des agendas » : l'agenda principal seul, sans appel.
  async function liveCalendars(google, userId, row, action) {
    if (!hasListRight(row)) return normalizeCalendars(null, { calendarList: false });
    const items = await withAccess(google, userId, row, action, (accessToken) => google.listCalendars(accessToken));
    return items === RECONNECT ? RECONNECT : normalizeCalendars(items, { calendarList: true });
  }

  // Lit chaque agenda choisi. gone : ceux que Google ne connaît plus. Une
  // autre panne sur un seul agenda fait échouer toute la lecture : jamais une
  // réponse à moitié remplie, qui ferait croire à une journée vide.
  async function readCalendars(google, accessToken, ids, window) {
    const calendars = [];
    const gone = [];
    let dead = null;
    let broken = null;
    for (let first = 0; first < ids.length; first += READ_BATCH) {
      const batch = ids.slice(first, first + READ_BATCH);
      const results = await Promise.allSettled(batch.map((id) => google.listEvents(accessToken, id, window)));
      results.forEach((result, index) => {
        if (result.status === "fulfilled") calendars.push({ calendarId: batch[index], items: result.value.items });
        else if (result.reason instanceof GoogleError && result.reason.kind === "not_found") gone.push(batch[index]);
        else if (result.reason instanceof GoogleError && needsReconnect(result.reason.kind)) dead ??= result.reason;
        else broken ??= result.reason;
      });
    }
    if (dead ?? broken) throw dead ?? broken;
    return { calendars, gone };
  }

  const actions = {
    // « Lier » : un state neuf (seule son empreinte est rangée) et le lien vers Google.
    async start({ userId, google }) {
      const at = now();
      try {
        await store.purgeStates(new Date(at.getTime() - DAY_MS).toISOString());
      } catch {
        note("agenda_purge", { action: "start", userId, outcome: "purge_failed", kind: "store" });
      }
      const limit = linkAllowed(await store.stateTimes(userId, new Date(at.getTime() - HOUR_MS).toISOString()), at);
      if (!limit.allowed) return tooMany(limit.retryAfterSeconds);
      const state = newState();
      await store.insertState({ stateHash: await hashState(state), userId });
      return ok({ url: google.authUrl(state) });
    },

    // Retour de Google : le state est réservé (une seule fois), le code échangé
    // contre les jetons, le jeton de reconnexion rangé chiffré.
    async finish({ userId, body, google }) {
      const { code, state } = body;
      if (!isPlausibleState(state)) return fail(400, "bad_state");
      if (typeof code !== "string" || code === "" || code.length > MAX_CODE_LENGTH) return fail(400, "bad_code");
      const at = now();
      const claimed = await store.claimState({ stateHash: await hashState(state), userId, usedAt: at.toISOString() });
      const problem = checkClaimedState(claimed, { userId, now: at });
      if (problem) return fail(400, problem);

      let tokens;
      try {
        tokens = await google.exchangeCode(code);
      } catch (err) {
        const refusedCode = err instanceof GoogleError && ["invalid_grant", "rejected", "bad_request"].includes(err.kind);
        if (refusedCode) return fail(400, "bad_code", { log: { kind: err.kind, reason: err.reason } });
        throw err;
      }
      const rights = readGrantedScopes(tokens.scope);
      if (!rights.events) {
        // Sans les événements, rien à afficher : pas de lien, et l'accès tout
        // juste accordé (la liste seule) est rendu à Google.
        await revokeQuietly(google, tokens.refreshToken, userId, "finish");
        return fail(400, "events_scope_refused");
      }
      try {
        // Premier lien : l'agenda principal. Reconnexion : le choix est gardé
        // (les agendas disparus en sont retirés à la lecture suivante) ; sans
        // le droit « liste », seul l'agenda principal peut y rester.
        const previous = await store.loadConnection(userId);
        const kept = previous ? chosen(previous) : null;
        const selected = kept !== null && rights.calendarList
          ? kept
          : selectionAfterLink({ calendars: normalizeCalendars(null, { calendarList: false }), previous: kept });
        const { enc, keyVersion } = await encryptToken(keyring, tokens.refreshToken, { userId });
        await store.saveConnection({ userId, refreshTokenEnc: enc, keyVersion, grantedScopes: rights.granted, selectedCalendars: selected });
        return ok({ linked: true, status: "active", calendarList: rights.calendarList }, { keyVersion, calendars: selected.length });
      } catch (err) {
        // Le jeton n'a pas pu être rangé : il ne doit pas rester valable sans que personne le sache.
        await revokeQuietly(google, tokens.refreshToken, userId, "finish");
        throw err;
      }
    },

    // Ce que sait la BASE, et rien d'autre : jamais de demande à Google (ouvrir
    // les Réglages ne dépend pas de Google). « À reconnecter » est connu quand
    // une lecture a trouvé le lien mort. Pas de noms d'agendas : voir calendars.
    async status({ userId }) {
      const row = await store.loadConnection(userId);
      if (!row) return ok({ linked: false }, { outcome: "not_linked" });
      const status = isActive(row) ? "active" : "needs_reconnect";
      const selected = chosen(row);
      return ok({ linked: true, status, calendarList: hasListRight(row), selected }, { outcome: status === "active" ? "ok" : "needs_reconnect", calendars: selected.length });
    },

    // Écran « Choix des agendas ». Sans `selected` : la liste lue chez Google à
    // l'instant, noms compris (les agendas disparus sont retirés du choix).
    // Avec `selected` : le choix est enregistré.
    async calendars({ userId, body, google }) {
      const row = await store.loadConnection(userId);
      if (!row) return fail(409, "not_linked");
      if (!isActive(row)) return fail(409, "needs_reconnect");
      if (!Object.hasOwn(body, "selected")) {
        const calendars = await liveCalendars(google, userId, row, "calendars");
        if (calendars === RECONNECT) return fail(409, "needs_reconnect");
        const { selected, removed } = pruneSelection(chosen(row), calendars);
        if (removed > 0) await store.saveSelection(userId, selected);
        return ok({ calendarList: hasListRight(row), calendars: calendarsWithSelection(calendars, selected) }, { calendars: calendars.length, removed });
      }
      const shape = cleanSelection(body.selected, []);
      if (shape.error) return fail(400, shape.error);
      const calendars = await liveCalendars(google, userId, row, "calendars");
      if (calendars === RECONNECT) return fail(409, "needs_reconnect");
      const { selected } = cleanSelection(body.selected, calendars);
      await store.saveSelection(userId, selected);
      return ok({ ok: true, selected }, { calendars: selected.length });
    },

    async events({ userId, body, google }) {
      const at = now();
      const asked = { localDate: body.localDate, timeZone: body.timeZone };
      const problem = dateProblem(asked, at);
      if (problem) return fail(400, problem);
      const row = await store.loadConnection(userId);
      if (!row) return ok({ linked: false }, { outcome: "not_linked" });
      const toReconnect = ok({ linked: true, status: "needs_reconnect" }, { outcome: "needs_reconnect" });
      if (!isActive(row)) return toReconnect;

      // Une lecture par minute : refus sans rien demander à Google. La
      // réservation en base départage deux appels arrivés ensemble ; une
      // lecture en échec compte aussi (Google n'est pas rappelé en boucle).
      const limit = readAllowed(row.last_read_at, at);
      if (!limit.allowed) return tooMany(limit.retryAfterSeconds);
      const mine = await store.claimRead({
        userId, lastReadAt: row.last_read_at ?? null,
        cutoffIso: new Date(at.getTime() - READ_INTERVAL_MS).toISOString(), nowIso: at.toISOString(),
      });
      if (!mine) return tooMany(READ_INTERVAL_MS / 1000);

      const ids = chosen(row);
      let read = { calendars: [], gone: [] };
      if (ids.length > 0) {
        const window = dayWindow(asked.localDate, asked.timeZone);
        read = await withAccess(google, userId, row, "events", (accessToken) => readCalendars(google, accessToken, ids, window));
        if (read === RECONNECT) return toReconnect;
      }
      if (read.gone.length > 0) {
        try {
          await store.saveSelection(userId, ids.filter((id) => !read.gone.includes(id)));
        } catch {
          note("agenda_prune", { action: "events", userId, outcome: "prune_failed", kind: "store" });
        }
      }
      const { days, skipped } = dayEvents(read.calendars, asked);
      const count = (lists) => Object.values(lists).reduce((sum, value) => sum + (Array.isArray(value) ? value.length : value), 0);
      return ok({ linked: true, status: "active", fetchedAt: at.toISOString(), days }, {
        calendars: read.calendars.length, events: count(days), skipped: count(skipped), removed: read.gone.length,
      });
    },

    // « Délier » : la ligne du compte est effacée même si Google ne répond pas
    // (unlinkFlow) ; revoked dit si Google a confirmé.
    async unlink({ userId, google }) {
      const result = await unlinkFlow({
        userId,
        loadConnection: (id) => store.loadConnection(id),
        decrypt: (row) => decryptToken(keyring, row.refresh_token_enc, row.key_version, { userId }),
        revoke: (token) => google.revoke(token),
        deleteConnection: (id) => store.deleteConnection(id),
        deleteStates: (id) => store.deleteStates(id),
        log,
      });
      return ok(result, { revoked: result.revoked });
    },
  };

  async function answer(request) {
    if (request.method !== "POST") return { result: fail(405, "method_not_allowed", { headers: { allow: "POST, OPTIONS" } }) };

    const bearer = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "");
    if (!bearer || bearer[1].length > MAX_TOKEN_LENGTH) return { result: fail(401, "unauthorized") };
    let verified;
    try {
      verified = await getClaims(bearer[1]);
    } catch {
      return { result: fail(503, "auth_unavailable") };
    }
    const session = readSession(verified, now());
    if (session.problem === "auth_unavailable") return { result: fail(503, "auth_unavailable") };
    if (!session.userId) return { result: fail(401, "unauthorized") };
    const { userId } = session;

    let body;
    try {
      if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) throw new Error("corps trop long");
      const text = await request.text();
      if (text.length > MAX_BODY_BYTES) throw new Error("corps trop long");
      body = JSON.parse(text);
    } catch {
      return { userId, result: fail(400, "bad_request") };
    }
    const named = body !== null && typeof body === "object" && !Array.isArray(body) && typeof body.action === "string";
    if (!named || !ACTIONS.includes(body.action) || !Object.hasOwn(actions, body.action)) return { userId, result: fail(400, "bad_action") };

    const { action } = body;
    // Un budget de temps pour tout ce que cet appel demande à Google (5 s), pour
    // rester sous les 6 s où l'app abandonne (la base s'y ajoute).
    const google = provider.withBudget();
    try {
      return { userId, action, result: await actions[action]({ userId, body, google }) };
    } catch (err) {
      return { userId, action, result: failure(err) };
    }
  }

  return async function handle(request) {
    const cors = { vary: "Origin" };
    const origin = request.headers.get("origin");
    if (origin !== null) {
      if (origin !== appOrigin) {
        note("agenda_request", { outcome: "forbidden_origin", httpStatus: 403 });
        return send(fail(403, "forbidden_origin"), cors);
      }
      cors["access-control-allow-origin"] = appOrigin;
      cors["access-control-expose-headers"] = "Retry-After";
    }
    // Demande préalable du navigateur (« preflight ») : elle ne porte ni
    // session ni corps, et ne fait rien d'autre que recevoir la permission.
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { ...cors, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": ALLOWED_REQUEST_HEADERS, "access-control-max-age": "600" },
      });
    }

    const startedAt = now().getTime();
    let outcome;
    try {
      outcome = await answer(request);
    } catch {
      outcome = { result: fail(500, "server_error", { log: { kind: "unexpected" } }) };
    }
    const { result, userId, action } = outcome;
    note("agenda_request", {
      action, userId, outcome: result.body.error ?? "ok", httpStatus: result.status,
      ms: Math.max(0, Math.round(now().getTime() - startedAt)), ...result.log,
    });
    return send(result, cors);
  };
}
