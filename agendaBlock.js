// Bandeau « Aujourd'hui dans l'agenda » de l'écran « Aujourd'hui » : le DESSIN
// seulement. Les décisions (copie locale, lectures, jour, dépliage) sont dans
// agendaReads.js ; les textes dans agendaLogic.js. Tout est construit avec
// createElement et textContent : un titre d'événement reste du texte, jamais
// du HTML. Classes : contrat du banc (scripts/bench/scenarios/agenda.js).
import { createAgendaReads } from "./agendaReads.js";
import { agendaApi } from "./agendaApi.js";
import { agendaLink } from "./agendaSettings.js";
import { serverAllowed } from "./authGate.js";
import { getAgendaCache, saveAgendaRead, saveAgendaLink, clearAgendaCache } from "./storage.js";
import { deviceTimeZone } from "./localDate.js";
import { EMPTY_DAY_TEXT, SETTINGS_TEXTS, dayLabel } from "./agendaLogic.js";

// Session vérifiée (porte serveur) et réseau présent : sinon, aucune lecture.
const online = () => serverAllowed() && globalThis.navigator?.onLine !== false;

let redraw = () => {};

// Les lectures de l'app, branchées sur la vraie fonction et la copie locale.
export const agendaReads = createAgendaReads({
  api: agendaApi,
  cache: { read: getAgendaCache, saveRead: saveAgendaRead, saveLink: saveAgendaLink, clear: clearAgendaCache },
  now: () => new Date(),
  timeZone: deviceTimeZone,
  isOnline: online,
  onChange: () => redraw(),
  onError: (err) => console.error(err),
});

function el(tag, { className, text, attrs } = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [name, value] of Object.entries(attrs ?? {})) node.setAttribute(name, value);
  return node;
}

function button(className, label, onClick, attrs = {}) {
  const node = el("button", { className, text: label, attrs: { type: "button", ...attrs } });
  node.addEventListener("click", onClick);
  return node;
}

// Le bouton qui avait le focus le retrouve après un dessin (VoiceOver, clavier).
function focusKey(node) {
  if (node.classList.contains("agenda-day")) return `.agenda-day[data-day=${node.dataset.day}]`;
  for (const name of ["agenda-toggle", "agenda-reconnect"]) if (node.classList.contains(name)) return `.${name}`;
  return null;
}

function draw(host, userId) {
  const view = agendaReads.view({ online: serverAllowed() });
  const focused = host.contains(document.activeElement) ? focusKey(document.activeElement) : null;
  host.hidden = !view.visible;
  if (!view.visible) {
    host.replaceChildren();
    return;
  }
  // Ligne repliée : le jour et le nombre, puis l'heure de la copie (sa place
  // est gardée même vide : aucun saut quand la réponse arrive).
  const toggle = button("agenda-toggle", undefined, () => agendaReads.toggle(), { "aria-expanded": String(view.expanded) });
  const text = el("span");
  text.append(el("span", { className: "agenda-summary", text: view.summary }), el("span", { className: "agenda-copy", text: view.copy }));
  toggle.append(text);
  const parts = [toggle];

  if (view.note) {
    const note = el("p", { className: "agenda-note", text: view.note });
    if (view.reconnect) {
      const reconnect = button("agenda-reconnect", SETTINGS_TEXTS.reconnectButton, () => agendaLink.start(userId));
      reconnect.disabled = view.reconnectDisabled;
      note.append(el("br"), reconnect);
    }
    parts.push(note);
  }

  if (view.expanded) {
    const days = el("div", { className: "agenda-days" });
    for (const day of ["today", "tomorrow"]) {
      const choice = button("agenda-day", dayLabel(day), () => agendaReads.chooseDay(day), { "aria-pressed": String(view.day === day) });
      choice.dataset.day = day;
      days.append(choice);
    }
    const list = el("div", { className: "agenda-list" });
    for (const event of view.events) {
      const row = el("div", { className: "agenda-event" });
      row.append(el("span", { className: "agenda-event-time", text: event.time }), el("span", { className: "agenda-event-title", text: event.title }));
      list.append(row);
    }
    if (view.emptyDay) list.append(el("p", { className: "empty", text: EMPTY_DAY_TEXT }));
    parts.push(days, list);
  }

  host.replaceChildren(...parts);
  if (focused) host.querySelector(focused)?.focus({ preventScroll: true });
}

// Dessine le bandeau dans `host` (#agenda-block, créé une fois par app.js et
// gardé d'un rendu à l'autre) et le tient à jour sur place, sans redessiner
// l'écran. userId : le compte de l'appareil.
export function mountAgendaBlock(host, { userId }) {
  redraw = () => {
    if (host.isConnected) draw(host, userId);
  };
  redraw();
}
