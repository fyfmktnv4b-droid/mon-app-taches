// Lectures de l'agenda pour le bandeau « Aujourd'hui dans l'agenda » : tout ce
// qui n'est pas du dessin.
//   - arrivée sur « Aujourd'hui » : la copie locale seulement (sans réseau),
//     le bandeau replié, le jour choisi (Demain à partir de 20:00) ;
//   - lecture « events » APRÈS le dessin, jamais attendue par l'écran : une
//     seule à la fois, jamais en rafale (heure notée au départ, 5 min entre
//     deux lectures hors entrée, attente imposée par un 429 respectée) ;
//   - réponse appliquée sur place : copie enregistrée, à reconnecter, ou plus lié ;
//   - le jour ne change qu'à l'arrivée, au dépliage ou par un bouton de jour :
//     ni un redessin, ni une réponse, ni l'heure qui passe ne le changent.
// Les textes viennent de agendaLogic.js (bannerView). Le dessin sera fait par
// agendaBlock.js. Le lien lui-même (lier, délier, status) reste à agendaLink.js.
import { bannerView, classifyReply, dayDateOf, dayToShow, shouldRead } from "./agendaLogic.js";
import { localDateString } from "./localDate.js";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const DAYS = ["today", "tomorrow"];
// Déclencheurs de l'app -> règle de shouldRead. Une arrivée sur « Aujourd'hui »
// suit la règle du premier plan (Q1) : jamais lu dans la session, ou plus de 5 min.
const TRIGGERS = { enter: "enter", arrive: "foreground", foreground: "foreground" };

async function quietly(work) {
  try {
    await work();
  } catch (_err) {
    // La copie locale est un confort : son échec ne change pas ce qui est montré.
  }
}

// api : { call(action, params, { userId }) } (agendaApi.js) ;
// cache : { read, saveRead, saveLink, clear } (storage.js) ;
// now : () => Date ; timeZone : () => fuseau ; isOnline : () => booléen ;
// onChange : () => le bandeau se redessine ; onError : (erreur) => un dessin a
// planté (par défaut : rien).
export function createAgendaReads({ api, cache, now, timeZone, isOnline, onChange = () => {}, onError = () => {} }) {
  let owner = null;        // compte dont la copie a été lue
  let link = "none";       // "none" | "active" | "reconnect"
  let meta = { calendarList: null, selectedCount: null };
  let copy = null;         // { fetchedAt, days } ou null
  let reply = null;        // classifyReply de la dernière lecture de la session
  let lastReadAt = null;   // départ de la dernière lecture (ms)
  let retryUntil = null;   // fin de l'attente imposée par un 429 (ms), en mémoire seulement
  let reading = false;
  let loading = Promise.resolve();
  let copyVersion = 0;     // change à chaque réponse appliquée : une copie lue avant ne la remplace pas
  let generation = 0;      // change à la remise à zéro : une réponse tardive est ignorée
  let day = null;          // "today" | "tomorrow", choisi à l'arrivée ou au dépliage
  let baseDate = "";       // date locale au moment du choix du jour
  let expanded = false;

  // Un dessin qui plante n'arrête jamais une lecture : arrive() et refresh()
  // ne rejettent pas pour lui. L'erreur part vers onError, et une erreur de
  // onError lui-même s'arrête ici.
  const changed = () => {
    try {
      onChange();
    } catch (err) {
      try {
        onError(err);
      } catch (_err) {
        // Rien de plus à faire : la lecture continue.
      }
    }
  };

  function chooseDayNow() {
    const instant = now();
    const zone = timeZone();
    day = dayToShow(instant, zone);
    baseDate = localDateString(instant, zone);
  }

  async function loadCopy(userId, round, version) {
    let row;
    try {
      row = await cache.read(userId);
    } catch (_err) {
      return; // copie illisible : ce qui était su reste
    }
    if (round !== generation || version !== copyVersion) return;
    owner = userId;
    const status = isObject(row) ? row.status : null;
    link = status === "active" || status === "reconnect" ? status : "none";
    meta = { calendarList: row?.calendarList ?? null, selectedCount: row?.selectedCount ?? null };
    copy = link !== "none" && typeof row.fetchedAt === "string" && isObject(row.days) ? { fetchedAt: row.fetchedAt, days: row.days } : null;
    changed();
  }

  // Chaque arrivée sur « Aujourd'hui » (pas un simple redessin). Ne lit que la
  // copie locale ; ne rejette jamais.
  function arrive(userId) {
    chooseDayNow();
    expanded = false;
    loading = loadCopy(userId, generation, copyVersion);
    return loading;
  }

  async function applyReply(userId, result) {
    reply = classifyReply(result);
    copyVersion += 1;
    if (reply.kind === "ok") {
      link = "active";
      copy = { fetchedAt: result.body.fetchedAt, days: result.body.days };
      await quietly(() => cache.saveRead(userId, { ...copy }));
    } else if (reply.kind === "needs_reconnect") {
      link = "reconnect";
      await quietly(() => cache.saveLink(userId, { status: "reconnect", ...meta }));
    } else if (reply.kind === "not_linked") {
      link = "none";
      copy = null;
      await quietly(() => cache.clear());
    } else if (reply.kind === "rate_limited") {
      retryUntil = now().getTime() + reply.seconds * 1000;
    }
  }

  // Après le dessin. trigger : "enter" (entrée dans l'app) | "arrive" (arrivée
  // sur « Aujourd'hui ») | "foreground" (retour au premier plan). La promesse
  // suit la lecture (pour les tests) : l'app ne l'attend jamais. Ne rejette
  // jamais : réseau, copie locale et dessin en échec sont tous rattrapés.
  async function refresh(userId, trigger) {
    const round = generation;
    await loading;
    if (round !== generation || userId !== owner || !Object.hasOwn(TRIGGERS, trigger)) return;
    const decision = shouldRead({
      linked: link === "active", online: isOnline(), now: now(), lastReadAt, retryUntil, trigger: TRIGGERS[trigger], busy: reading,
    });
    if (!decision.read) {
      if (decision.reason === "offline") {
        reply = { kind: "offline" };
        changed();
      }
      return;
    }
    reading = true;
    lastReadAt = now().getTime();
    try {
      const zone = timeZone();
      let result;
      try {
        result = await api.call("events", { localDate: localDateString(now(), zone), timeZone: zone }, { userId });
      } catch (_err) {
        result = { error: "network" };
      }
      if (round !== generation) return;
      await applyReply(userId, result);
      if (round !== generation) return;
      changed();
    } finally {
      if (round === generation) reading = false;
    }
  }

  // La ligne repliée touchée : déplier choisit le jour ; replier le garde.
  function toggle() {
    if (!expanded) chooseDayNow();
    expanded = !expanded;
    changed();
  }

  // Un bouton de jour : la liste et la ligne repliée suivent.
  function chooseDay(next) {
    if (!DAYS.includes(next)) return;
    day = next;
    changed();
  }

  // Déconnexion, ou lien défait dans les Réglages : tout est oublié, et une
  // réponse encore en route sera ignorée.
  function reset() {
    generation += 1;
    owner = null;
    link = "none";
    meta = { calendarList: null, selectedCount: null };
    copy = null;
    reply = null;
    lastReadAt = null;
    retryUntil = null;
    reading = false;
    loading = Promise.resolve();
    day = null;
    baseDate = "";
    expanded = false;
    changed();
  }

  // Ce que montre le bandeau (bannerView), plus l'état du dépliage.
  // online : la session est vérifiée (sinon « Reconnecter » est grisé, Q5).
  function view({ online = true } = {}) {
    const base = day
      ? bannerView({ link, reply, copy, day, localDate: baseDate, timeZone: timeZone() })
      : bannerView({ link: "none" });
    const dayDate = day ? dayDateOf(baseDate, day) : "";
    const known = isObject(copy?.days) && Object.hasOwn(copy.days, dayDate) && Array.isArray(copy.days[dayDate]);
    return {
      ...base,
      expanded,
      day,
      emptyDay: base.visible && known && base.events.length === 0,
      reconnectDisabled: !online,
    };
  }

  return { arrive, refresh, toggle, chooseDay, reset, view };
}
