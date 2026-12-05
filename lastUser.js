// Repère « dernier utilisateur connecté », gardé dans localStorage : lu sans
// attendre au démarrage, et rangé au même endroit que la session du SDK (si iOS
// efface les données du site, les deux disparaissent ensemble). clearLocalData
// (storage.js) ne le touche pas : il est effacé seulement par clearMarker(),
// à une vraie déconnexion. Contenu : voir lastUserLogic.js (jamais de jeton).
//
// Le repère « tâches lues » est à part : il accompagne la copie des tâches, et
// clearLocalData l'efface avec elle.
import { makeMarker, parseMarker, parseTasksRead, tasksNeverRead } from "./lastUserLogic.js";
import { TASKS_READ_KEY, getPendingMutations } from "./storage.js";

const KEY = "mon-app-taches.lastUser";

// localStorage peut être absent ou refuser l'écriture (navigation privée) :
// sans repère, l'app se comporte simplement comme avant (écran de connexion).
export function readMarker() {
  try {
    return parseMarker(localStorage.getItem(KEY));
  } catch (_err) {
    return null;
  }
}

export function writeMarker(userId, email) {
  try {
    localStorage.setItem(KEY, JSON.stringify(makeMarker(userId, email)));
  } catch (err) {
    console.error(err);
  }
}

export function clearMarker() {
  try {
    localStorage.removeItem(KEY);
  } catch (err) {
    console.error(err);
  }
}

// Pour créer une tâche en file quand la porte serveur est fermée.
export function offlineUserId() {
  const marker = readMarker();
  if (!marker) throw new Error("Session expirée, reconnecte-toi.");
  return marker.userId;
}

// Après une lecture serveur acceptée des tâches de ce compte.
export function markTasksRead(userId, count) {
  if (!userId) return;
  try {
    localStorage.setItem(TASKS_READ_KEY, JSON.stringify({ userId, hasRows: count > 0 }));
  } catch (err) {
    console.error(err);
  }
}

function readTasksReadMark() {
  try {
    return parseTasksRead(localStorage.getItem(TASKS_READ_KEY));
  } catch (_err) {
    return null;
  }
}

// Vrai si `tasks` (la copie) ne permet pas de dire « aucune tâche » (voir
// tasksNeverRead) pour le compte du repère.
export async function copyNeverRead(tasks) {
  let deletePending = false;
  try {
    deletePending = (await getPendingMutations()).some((mutation) => mutation.type === "delete");
  } catch (_err) {
    // File illisible : rien n'explique une copie vide.
  }
  return tasksNeverRead({
    tasks, mark: readTasksReadMark(), userId: readMarker()?.userId ?? null, deletePending,
  });
}
