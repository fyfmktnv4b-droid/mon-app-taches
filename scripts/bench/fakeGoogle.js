// FAUX écran d'accord Google du banc. Le banc ne parle JAMAIS à Google :
//   - l'adresse réelle de l'écran d'accord (REAL_GOOGLE_AUTH_ORIGIN, celle que
//     l'app accepte comme destination de « Lier ») est réécrite dans la COPIE
//     de l'app vers fakeGoogleOrigin() (voir appCopy.js) ;
//   - ce nom est un sous-domaine de supabase.co : le résolveur de Chrome
//     l'envoie déjà au faux serveur (isolation.js), sans nouvelle règle ;
//   - toute autre adresse Google restée dans la copie fait échouer sa
//     préparation (realGoogleAddresses, via leftovers d'appCopy.js).
// Ici : les règles pures du faux écran d'accord. Le serveur qui les applique
// est dans fakeSupabase.js (handleGoogle).

export const REAL_GOOGLE_AUTH_ORIGIN = "https://accounts.google.com";
export const FAKE_GOOGLE_SUBDOMAIN = "faux-google";
export const fakeGoogleOrigin = (apiPort) => `http://${FAKE_GOOGLE_SUBDOMAIN}.supabase.co:${apiPort}`;

export const GOOGLE_AUTH_PATH = "/o/oauth2/v2/auth";
// Page de retour de l'app (plan P1, étape 8) : Google y renvoie code et state.
export const AGENDA_RETURN_PATH = "/agenda-retour.html";

// Les deux droits demandés (plan P1).
export const SCOPE_LIST = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
export const SCOPE_EVENTS = "https://www.googleapis.com/auth/calendar.events.readonly";

// Ce que la personne fait sur l'écran d'accord :
//   full           : les deux cases cochées ;
//   partial-list   : « liste des agendas » décochée (événements seulement) ;
//   partial-events : « événements » décochée (liste seulement) ;
//   denied         : refus total (« Annuler ») ;
//   bad-state      : retour avec un state qui n'est pas celui envoyé.
export const CONSENT_MODES = ["full", "partial-list", "partial-events", "denied", "bad-state"];

const GRANTED = {
  full: [SCOPE_LIST, SCOPE_EVENTS],
  "partial-list": [SCOPE_EVENTS],
  "partial-events": [SCOPE_LIST],
  denied: [],
  "bad-state": [SCOPE_LIST, SCOPE_EVENTS],
};

function checkMode(mode) {
  if (!CONSENT_MODES.includes(mode)) throw new Error(`faux Google : mode d'accord inconnu « ${mode} »`);
}

export function grantedScopes(mode) {
  checkMode(mode);
  return [...GRANTED[mode]];
}

// State falsifié : même longueur et mêmes caractères permis que le vrai (il
// passe la page de retour et ATTEINT le serveur), mais pas celui envoyé.
function forgeState(state) {
  return state.slice(0, -1) + (state.endsWith("A") ? "B" : "A");
}

// Adresse où le faux Google renvoie le navigateur après l'accord (ou le refus).
export function consentRedirect({ mode, redirectUri, state, code }) {
  checkMode(mode);
  const back = new URL(redirectUri);
  if (mode === "denied") {
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("state", state);
    return back.href;
  }
  back.searchParams.set("code", code);
  back.searchParams.set("state", mode === "bad-state" ? forgeState(state) : state);
  back.searchParams.set("scope", GRANTED[mode].join(" "));
  return back.href;
}

// Noms d'hôte Google réels présents dans un texte (copie de l'app).
const REAL_GOOGLE_HOST = /\b(?:[a-z0-9-]+\.)*(?:google\.com|googleapis\.com|googleusercontent\.com)\b/gi;
export function realGoogleAddresses(text) {
  return [...text.matchAll(REAL_GOOGLE_HOST)].map((m) => m[0]);
}
