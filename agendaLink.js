// Liaison Google Agenda côté app : tout ce qui n'est pas du dessin.
//   - départ vers Google (« start », adresse vérifiée, marque de départ en MÉMOIRE) ;
//   - retour : relevé UNE fois au démarrage (takeAgendaReturn), gardé en mémoire
//     jusqu'à la session vérifiée (10 min au plus), puis « finish » UNE fois ;
//   - Réglages : copie locale d'abord, puis UN « status » (après « finish ») ;
//   - Délier, choix des agendas (jamais deux enregistrements croisés).
// Le code et le state de Google ne vont que dans la requête « finish » : ni
// dans l'état exposé (snapshot, view), ni dans un stockage, ni dans la console.
// Les textes viennent de agendaLogic.js. Le dessin est fait par agendaSettings.js.
import {
  RETURN_KEY, SETTINGS_TEXTS, agendaSettingsView, readStatus, linkFromCache, startResult, linkMessage,
  messageAfterFinish, isReturnFresh, linkAbandoned, unlinkClearsCopy, unlinkMessage, readCalendars,
  readSavedSelection, linkChange, calendarsMessage,
} from "./agendaLogic.js";
import { takeAgendaReturn } from "./agendaReturn.js";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const quietly = async (work) => {
  try {
    return await work();
  } catch (_err) {
    return null; // la copie locale est un confort : son échec ne change pas l'écran
  }
};

// api : { call(action, params, { userId }) } (agendaApi.js) ; storage : le stockage
// de l'onglet ; cache : { read, saveLink, clear } (storage.js) ; now : () => ms ;
// navigate : (url) => départ ; onChange : () => l'écran se redessine ;
// onError : (erreur) => un redessin a planté (par défaut : rien).
export function createAgendaLink({ api, storage, cache, now, navigate, onChange = () => {}, onError = () => {} }) {
  let pending = null;          // retour accordé, en attente de la session vérifiée
  let finishing = null;        // promesse de « finish » en cours
  let lastFinish = null;       // réponse de « finish », tranchée par le prochain « status »
  let busy = null;             // "starting" | "leaving" | "unlinking" | null
  let startedAt = null;        // marque de départ vers Google (D5), en mémoire seulement
  let saving = false;          // un choix d'agendas est en cours d'enregistrement
  let settingsRequested = false;
  let link = null;             // { linked: false } | { linked: true, status, calendarList, selectedCount } | null
  let message = "";
  let generation = 0;          // change à la déconnexion : une réponse tardive est ignorée

  // Un redessin qui plante n'arrête jamais le travail en cours (« Délier »
  // irait sinon à moitié, ou resterait bloqué) : l'erreur part vers onError,
  // et une erreur de onError lui-même s'arrête ici.
  const changed = () => {
    try {
      onChange();
    } catch (err) {
      try {
        onError(err);
      } catch (_err) {
        // Rien de plus à faire : le travail continue.
      }
    }
  };

  // Un retour resté trop longtemps sans session : abandonné, « expiré ».
  function dropStale() {
    if (pending && !isReturnFresh(pending, now())) {
      pending = null;
      message = linkMessage({ returned: "expired" });
    }
  }

  function snapshot() {
    dropStale();
    return {
      busy: finishing || pending ? "finishing" : busy,
      message,
      link: link ? { ...link } : null,
    };
  }

  // Relevé du retour de Google, au démarrage. Vrai si un retour a été pris.
  function takeReturn() {
    const entry = takeAgendaReturn({ storage, now: now() });
    if (!entry) return false;
    settingsRequested = true;
    if (entry.kind === "granted") pending = entry;
    else message = linkMessage({ returned: entry.kind });
    changed();
    return true;
  }

  // Les Réglages à ouvrir sans l'accueil, une fois.
  function takeSettingsRequest() {
    const wanted = settingsRequested;
    settingsRequested = false;
    return wanted;
  }

  async function runFinish(entry, userId, round) {
    const reply = await api.call("finish", { code: entry.code, state: entry.state }, { userId });
    if (round !== generation) return;
    const body = isObject(reply) && reply.status === 200 && isObject(reply.body) ? reply.body : null;
    if (body && body.linked === true) {
      const calendarList = typeof body.calendarList === "boolean" ? body.calendarList : null;
      link = { linked: true, status: "active", calendarList, selectedCount: null };
      await quietly(() => cache.saveLink(userId, { status: "active", calendarList, selectedCount: null }));
      if (round !== generation) return;
    }
    lastFinish = reply;
    message = linkMessage(reply);
  }

  // La session de `userId` vient d'être vérifiée par le serveur.
  function sessionVerified(userId) {
    // Lire la copie au nom du compte vérifié efface celle d'un autre (storage.js).
    const dropForeign = quietly(() => cache.read(userId));
    dropStale();
    if (!finishing && pending) {
      const entry = pending;
      pending = null;
      const round = generation;
      finishing = runFinish(entry, userId, round).finally(() => {
        if (round === generation) finishing = null;
        changed();
      });
      changed();
    }
    return Promise.all([dropForeign, finishing]).then(() => undefined);
  }

  // Déconnexion (ou écran de connexion). Renvoie le message à montrer sur
  // l'écran de connexion si un retour de Google attendait (D3), sinon "".
  function signedOut() {
    dropStale();
    const said = pending ? SETTINGS_TEXTS.signInFirst : "";
    generation += 1;
    pending = null;
    finishing = null;
    lastFinish = null;
    busy = null;
    startedAt = null;
    saving = false;
    settingsRequested = false;
    link = null;
    message = "";
    try {
      storage?.removeItem(RETURN_KEY);
    } catch (_err) {
      // Stockage inaccessible : rien n'y a été écrit non plus.
    }
    changed();
    return said;
  }

  function saveLinkQuietly(userId) {
    if (!link?.linked) return quietly(() => cache.clear());
    const { status, calendarList, selectedCount } = link;
    return quietly(() => cache.saveLink(userId, { status, calendarList, selectedCount }));
  }

  // Ouverture des Réglages : la copie locale, puis un seul « status ». Rend deux
  // attentes : `copy` (la copie lue, sans réseau, sans attendre « finish ») et
  // `status` (la réponse appliquée). Aucune des deux n'échoue. Tant que rien
  // n'est su, le bloc montre la ligne neutre, ou « Liaison… en cours » pendant
  // « finish » ; jamais « pas lié » avant la réponse (agendaSettingsView).
  function openSettings(userId) {
    const round = generation;
    const copy = readCopy(userId, round);
    const status = copy.then(() => refreshStatus(userId, round)).catch(() => {});
    return { copy, status };
  }

  async function readCopy(userId, round) {
    if (link) return;
    const copy = linkFromCache(await quietly(() => cache.read(userId)));
    if (round !== generation) return;
    if (copy && !link) {
      link = copy;
      changed();
    }
  }

  async function refreshStatus(userId, round) {
    if (finishing) await finishing.catch(() => {});
    if (round !== generation) return;
    const reply = await api.call("status", {}, { userId });
    if (round !== generation) return;
    const read = readStatus(reply);
    if (read) {
      link = read;
      await saveLinkQuietly(userId);
      if (round !== generation) return;
    }
    if (lastFinish) {
      message = messageAfterFinish(lastFinish, link);
      lastFinish = null;
    }
    changed();
  }

  // « Lier » ou « Reconnecter ».
  async function start(userId) {
    if (busy || finishing || pending) return;
    const round = generation;
    busy = "starting";
    message = "";
    changed();
    const reply = await api.call("start", {}, { userId });
    if (round !== generation) return;
    const result = startResult(reply);
    if (result.url) {
      startedAt = now();
      busy = "leaving";
      changed();
      navigate(result.url);
      return;
    }
    busy = null;
    message = result.message;
    changed();
  }

  // Retour au premier plan, ou page restaurée par le retour arrière, sans
  // retour de Google : la liaison n'a pas abouti (D5).
  function cameBack() {
    const inFlight = busy === "starting" || finishing !== null || pending !== null;
    if (!linkAbandoned({ startedAt, inFlight })) return;
    startedAt = null;
    busy = null;
    message = SETTINGS_TEXTS.linkNotDone;
    changed();
  }

  // « Oui, délier ».
  async function unlink(userId) {
    if (busy || finishing || pending) return;
    const round = generation;
    busy = "unlinking";
    message = "";
    changed();
    const reply = await api.call("unlink", {}, { userId });
    if (round !== generation) return;
    if (unlinkClearsCopy(reply)) {
      link = { linked: false };
      await quietly(() => cache.clear());
      if (round !== generation) return;
    }
    message = unlinkMessage(reply);
    busy = null;
    changed();
  }

  // Un 409 : le lien a changé ailleurs (à reconnecter, ou défait).
  async function applyLinkChange(userId, reply) {
    const change = linkChange(reply);
    if (change === "reconnect") {
      link = { linked: true, status: "reconnect", calendarList: link?.calendarList ?? null, selectedCount: link?.selectedCount ?? null };
      await saveLinkQuietly(userId);
    } else if (change === "none") {
      link = { linked: false };
      await saveLinkQuietly(userId);
    }
  }

  // Ouverture du choix : un seul « calendars » sans choix. { calendars } ou { message }.
  async function loadCalendars(userId) {
    const round = generation;
    const reply = await api.call("calendars", {}, { userId });
    if (round !== generation) return { message: "" };
    const read = readCalendars(reply);
    if (read) return { calendars: read };
    await applyLinkChange(userId, reply);
    message = calendarsMessage(reply, "list");
    changed();
    return { message };
  }

  // Un choix à enregistrer : { selected } (gardé par le serveur), { message }, ou
  // { busy: true } si un enregistrement est déjà en cours (aucun appel).
  async function saveCalendars(userId, selected) {
    if (!Array.isArray(selected) || selected.length === 0) return { message: SETTINGS_TEXTS.keepOneCalendar };
    if (saving) return { busy: true };
    saving = true;
    const round = generation;
    try {
      const reply = await api.call("calendars", { selected: [...selected] }, { userId });
      if (round !== generation) return { message: "" };
      const ids = readSavedSelection(reply);
      if (ids) {
        if (link?.linked) {
          link = { ...link, selectedCount: ids.length };
          await saveLinkQuietly(userId);
        }
        changed();
        return { selected: ids };
      }
      await applyLinkChange(userId, reply);
      message = calendarsMessage(reply, "save");
      changed();
      return { message };
    } finally {
      if (round === generation) saving = false;
    }
  }

  // Ce que montre le bloc des Réglages (agendaLogic.js).
  function view({ online = true, confirming = false } = {}) {
    const s = snapshot();
    return agendaSettingsView({ link: s.link, busy: s.busy, online, confirming });
  }

  return {
    takeReturn, takeSettingsRequest, sessionVerified, signedOut, openSettings, start, cameBack,
    unlink, loadCalendars, saveCalendars, snapshot, view,
  };
}
