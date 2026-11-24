// Appel de la fonction serveur « agenda » (contrat : en tête de
// scripts/bench/fakeAgenda.js). Une seule porte d'entrée, `call`, qui :
//   - ne part que si la session est vérifiée (porte serveur, authGate.js) et
//     que l'appareil a du réseau ; sinon { error: "offline" }, sans réseau ;
//   - envoie le JETON DE SESSION du compte attendu dans `authorization`, jamais
//     la clé publique (qui, elle, va dans `apikey`) ; sans ce jeton : aucun appel ;
//   - n'envoie que les en-têtes autorisés par la fonction (CORS, agendaHandler.js) ;
//   - abandonne au bout de 6 s, lecture de la session comprise : { error: "timeout" } ;
//   - rend { status, body, retryAfter } (body : JSON, ou null s'il est illisible),
//     ou { error: "offline" | "timeout" | "network" | "no_session" | "bad_action" }.
// Ce module n'écrit RIEN : ni console, ni stockage. Le code de Google passe dans
// le corps de « finish » et nulle part ailleurs.
import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from "./supabaseClient.js";
import { serverAllowed } from "./authGate.js";
import { REQUEST_TIMEOUT_MS } from "./agendaLogic.js";

export const AGENDA_ACTIONS = Object.freeze(["start", "finish", "status", "calendars", "events", "unlink"]);
export const AGENDA_FUNCTION_URL = `${SUPABASE_URL}/functions/v1/agenda`;

const TIMEOUT = Symbol("timeout");

// readSession et post : la lecture de la session et l'envoi, fournis par
// l'appelant. Chacun n'est appelé qu'à UN endroit, dans send(), après la porte
// (serverGate.guard.test.js le vérifie).
export function createAgendaApi({ functionUrl, anonKey, readSession, isAllowed, isOnline, post, timeoutMs = REQUEST_TIMEOUT_MS }) {
  async function send(action, params, userId, signal) {
    if (!isAllowed()) return { error: "offline" };
    let token;
    try {
      const session = await readSession();
      token = session?.user?.id === userId ? session.access_token : null;
    } catch (_err) {
      token = null;
    }
    if (typeof token !== "string" || token === "" || token === anonKey) return { error: "no_session" };
    let response;
    try {
      response = await post(functionUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, apikey: anonKey, "content-type": "application/json" },
        body: JSON.stringify({ ...params, action }),
        signal,
      });
    } catch (_err) {
      return signal.aborted ? TIMEOUT : { error: "network" };
    }
    let body = null;
    try {
      body = await response.json();
    } catch (_err) {
      if (signal.aborted) return TIMEOUT;
      body = null;
    }
    return { status: response.status, body, retryAfter: response.headers.get("retry-after") };
  }

  async function call(action, params = {}, { userId } = {}) {
    if (!AGENDA_ACTIONS.includes(action)) return { error: "bad_action" };
    if (!isAllowed() || !isOnline()) return { error: "offline" };
    if (typeof userId !== "string" || userId === "") return { error: "no_session" };
    const controller = new AbortController();
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(TIMEOUT); }, timeoutMs);
    });
    try {
      const result = await Promise.race([send(action, params ?? {}, userId, controller.signal), late]);
      return result === TIMEOUT ? { error: "timeout" } : result;
    } finally {
      clearTimeout(timer);
    }
  }

  return { call };
}

// L'appel tel que l'app l'utilise : vraie session, vraie porte, vrai réseau.
export const agendaApi = createAgendaApi({
  functionUrl: AGENDA_FUNCTION_URL,
  anonKey: SUPABASE_ANON_KEY,
  readSession: async () => (await supabase.auth.getSession()).data.session,
  isAllowed: serverAllowed,
  isOnline: () => globalThis.navigator?.onLine !== false,
  post: (...args) => globalThis.fetch(...args),
});
