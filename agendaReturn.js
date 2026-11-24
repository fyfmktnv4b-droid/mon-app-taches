// Page de retour de Google (agenda-retour.html). Google y renvoie le navigateur
// avec ?code=…&state=… (ou ?error=…). Cette page ne charge PAS le SDK Supabase :
// sur index.html, le SDK prendrait ?error=… pour un retour de connexion et
// risquerait de sauter la relecture de la session.
//
// Elle range au plus une entrée dans le stockage de l'onglet (sessionStorage,
// clé RETURN_KEY), puis part TOUT DE SUITE vers RETURN_DESTINATION avec
// location.replace : l'adresse qui porte le code ne reste ni à l'écran ni dans
// l'historique. Le code ne va nulle part ailleurs : ni console, ni page, ni
// réseau ; c'est l'app qui l'envoie à « finish » (takeAgendaReturn, étape 9).
// La destination est une constante : jamais une adresse lue dans les paramètres.
import { RETURN_DESTINATION, RETURN_KEY, RETURN_PAGE_PATH, readReturnEntry, returnEntry } from "./agendaLogic.js";

// `location` : l'adresse de la page ; `storage` : le stockage de l'onglet (peut
// manquer ou refuser) ; `now` : l'heure en millisecondes.
export function leaveReturnPage({ location, storage, now }) {
  try {
    const entry = returnEntry(location.search, now);
    // Une entrée plus ancienne ne doit pas survivre à un nouveau retour.
    storage.removeItem(RETURN_KEY);
    if (entry) storage.setItem(RETURN_KEY, JSON.stringify(entry));
  } catch (_err) {
    // Rien de rangé : l'app démarre comme d'habitude.
  }
  location.replace(RETURN_DESTINATION);
}

// Pour l'app : l'entrée laissée par la page, UNE fois. Elle est effacée en même
// temps qu'elle est lue ; si elle ne peut pas l'être, elle n'est pas utilisée
// (un rechargement la rejouerait). Fraîche et bien formée, sinon null.
export function takeAgendaReturn({ storage, now }) {
  let raw;
  try {
    raw = storage.getItem(RETURN_KEY);
    if (raw === null) return null;
    storage.removeItem(RETURN_KEY);
  } catch (_err) {
    return null;
  }
  return readReturnEntry(raw, now);
}

// Le stockage de l'onglet ; certains navigateurs refusent même d'y accéder.
function tabStorage() {
  try {
    return globalThis.sessionStorage;
  } catch (_err) {
    return null;
  }
}

// Chargé par la page de retour, et seulement par elle : l'app peut importer
// takeAgendaReturn sans que rien ne bouge.
const here = globalThis.location;
if (here && typeof here.pathname === "string" && here.pathname.endsWith(RETURN_PAGE_PATH)) {
  leaveReturnPage({ location: here, storage: tabStorage(), now: Date.now() });
}
