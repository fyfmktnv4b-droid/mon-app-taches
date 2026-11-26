// Bloc « Google Agenda » de l'écran Réglages : le DESSIN seulement. L'état, les
// appels et les messages sont dans agendaLink.js ; les textes dans agendaLogic.js.
// Tout est construit avec createElement et textContent : un nom d'agenda reste
// du texte, jamais du HTML. Identifiants : contrat du banc (scenarios/agenda.js).
import { createAgendaLink } from "./agendaLink.js";
import { agendaApi } from "./agendaApi.js";
import { getAgendaCache, saveAgendaLink, clearAgendaCache } from "./storage.js";
import { SETTINGS_TEXTS, toggleCalendar } from "./agendaLogic.js";
import { SAVED_SWITCH_MESSAGE } from "./settingsLogic.js";

function tabStorage() {
  try {
    return globalThis.sessionStorage ?? null;
  } catch (_err) {
    return null; // stockage de l'onglet refusé : aucun retour de Google à relever
  }
}

let redraw = () => {};

// La liaison de l'app, branchée sur le vrai réseau, la copie locale et l'onglet.
export const agendaLink = createAgendaLink({
  api: agendaApi,
  storage: tabStorage(),
  cache: { read: getAgendaCache, saveLink: saveAgendaLink, clear: clearAgendaCache },
  now: () => Date.now(),
  navigate: (url) => globalThis.location.assign(url),
  onChange: () => redraw(),
  onError: (err) => console.error(err),
});

function el(tag, { id, className, text, attrs } = {}) {
  const node = document.createElement(tag);
  if (id) node.id = id;
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [name, value] of Object.entries(attrs ?? {})) node.setAttribute(name, value);
  return node;
}

// Ajoute le bloc à la fin de `container` (l'écran Réglages, déjà dessiné) et le
// tient à jour. userId : le compte de l'appareil ; isOnline : la session est vérifiée ;
// onUnlinked : « Délier » a réussi (le bandeau oublie une lecture en route).
export function mountAgendaSettings(container, { userId, isOnline, onUnlinked = () => {} }) {
  const section = el("section", { id: "agenda-settings" });
  const top = el("div");
  const status = el("p", { id: "agenda-status", className: "field-status", attrs: { role: "status" } });
  const choice = el("div"); // zone du choix des agendas, gardée d'un dessin à l'autre
  section.append(top, status, choice);
  container.append(section);
  let confirming = false;
  let loadingChoice = false;

  function button(id, label, onClick, { secondary = false, disabled = false } = {}) {
    const node = el("button", { id, className: secondary ? "sheet-secondary" : undefined, text: label, attrs: { type: "button" } });
    node.disabled = disabled;
    node.addEventListener("click", onClick);
    top.append(node);
  }

  function draw() {
    const view = agendaLink.view({ online: isOnline(), confirming });
    if (!view.confirm) confirming = false;
    top.replaceChildren(el("h2", { text: SETTINGS_TEXTS.title }), el("p", { text: view.line }));
    if (view.count) top.append(el("p", { id: "agenda-calendars-count", text: view.count }));
    if (view.hint) top.append(el("p", { id: "agenda-link-hint", className: "empty", text: view.hint }));
    if (view.offline) top.append(el("p", { className: "empty", text: view.offline }));
    const off = { disabled: view.disabled };
    if (view.buttons.link) button("agenda-link", SETTINGS_TEXTS.linkButton, () => agendaLink.start(userId), off);
    if (view.buttons.reconnect) button("agenda-reconnect", SETTINGS_TEXTS.reconnectButton, () => agendaLink.start(userId), off);
    if (view.buttons.calendars) button("agenda-calendars-open", SETTINGS_TEXTS.calendarsButton, openChoice, off);
    if (view.buttons.unlink) button("agenda-unlink", SETTINGS_TEXTS.unlinkButton, () => { confirming = true; draw(); }, { ...off, secondary: true });
    if (view.confirm) {
      top.append(el("p", { text: view.confirm.question }));
      button("agenda-unlink-confirm", view.confirm.yes, () => {
        confirming = false;
        agendaLink.unlink(userId).then(() => { if (agendaLink.snapshot().link?.linked === false) onUnlinked(); }).catch((err) => console.error(err));
      }, off);
      button("agenda-unlink-cancel", view.confirm.no, () => { confirming = false; draw(); }, { ...off, secondary: true });
    }
    status.textContent = agendaLink.snapshot().message;
    if (view.state !== "active") choice.replaceChildren();
  }

  // Ouverture du choix : un seul appel « calendars », puis les cases.
  async function openChoice() {
    if (loadingChoice) return;
    loadingChoice = true;
    choice.replaceChildren(el("p", { className: "field-status", text: SETTINGS_TEXTS.calendarsLoading, attrs: { role: "status" } }));
    const result = await agendaLink.loadCalendars(userId);
    loadingChoice = false;
    if (!section.isConnected) return;
    choice.replaceChildren();
    if (result.calendars) showChoice(result.calendars);
  }

  function showChoice({ calendarList, calendars }) {
    const list = el("div", { id: "agenda-calendars" });
    const saved = el("p", { id: "agenda-calendars-status", className: "field-status", attrs: { role: "status" } });
    let chosen = calendars.filter((c) => c.selected).map((c) => c.id);
    for (const calendar of calendars) {
      const input = el("input", { attrs: { type: "checkbox" } });
      input.dataset.calendarId = calendar.id;
      input.checked = calendar.selected;
      const label = el("label", { className: "routine-check" });
      label.append(input, el("span", { text: calendar.name }));
      list.append(label);
    }
    // Une case enregistrée dès le toucher, sans redessin. Pendant l'envoi, toutes
    // les cases sont grisées : jamais deux enregistrements croisés.
    list.addEventListener("change", async (event) => {
      const input = event.target;
      if (!input.matches("input[data-calendar-id]")) return;
      const wanted = input.checked;
      saved.textContent = "";
      const next = toggleCalendar(chosen, input.dataset.calendarId, wanted);
      if (next.refused) {
        input.checked = true;
        saved.textContent = next.message;
        return;
      }
      const inputs = [...list.querySelectorAll("input[data-calendar-id]")];
      for (const box of inputs) box.disabled = true;
      const result = await agendaLink.saveCalendars(userId, next.selected);
      for (const box of inputs) box.disabled = false;
      if (result.selected) {
        chosen = result.selected;
        for (const box of inputs) box.checked = chosen.includes(box.dataset.calendarId);
        saved.textContent = SAVED_SWITCH_MESSAGE;
      } else {
        input.checked = !wanted; // la case ne montre jamais autre chose que ce que sait le serveur
      }
    });
    choice.append(el("p", { text: SETTINGS_TEXTS.calendarsTitle }));
    if (!calendarList) choice.append(el("p", { className: "empty", text: SETTINGS_TEXTS.calendarsPrimaryOnly }));
    choice.append(list, saved);
  }

  redraw = () => {
    if (section.isConnected) draw();
  };
  draw();
}
