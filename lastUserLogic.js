// Repère « dernier utilisateur connecté » : identifiant + e-mail MASQUÉ + date.
// Jamais de jeton, jamais l'adresse complète. Fonctions pures ; la lecture et
// l'écriture dans localStorage sont dans lastUser.js.

// "utilisateur@example.test" -> "u…@example.test". null si ce n'est pas une adresse.
export function maskEmail(email) {
  if (typeof email !== "string") return null;
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return null;
  return `${email[0]}…${email.slice(at)}`;
}

export function makeMarker(userId, email, now = new Date()) {
  return { userId, maskedEmail: maskEmail(email), at: now.toISOString() };
}

// Texte lu dans localStorage -> repère, ou null s'il est absent ou abîmé. Ne
// garde que les champs connus : une ancienne valeur ne peut rien y glisser.
export function parseMarker(raw) {
  if (typeof raw !== "string") return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch (_err) {
    return null;
  }
  if (!value || typeof value.userId !== "string" || value.userId === "") return null;
  const maskedEmail = typeof value.maskedEmail === "string" && value.maskedEmail.includes("…")
    ? value.maskedEmail
    : null;
  return { userId: value.userId, maskedEmail, at: typeof value.at === "string" ? value.at : null };
}

// Propriétaire des tâches en cache (elles portent le user_id du serveur) :
// secours quand le repère manque, par exemple au premier démarrage après la
// mise à jour. null si le cache est vide ; MIXED_OWNERS (qui n'est l'id de
// personne) si plusieurs comptes s'y trouvent, pour forcer l'effacement.
export const MIXED_OWNERS = "mixed-owners";

export function cacheOwner(tasks) {
  const ids = new Set(tasks.map((t) => t.user_id).filter((id) => typeof id === "string" && id !== ""));
  if (ids.size === 0) return null;
  return ids.size === 1 ? [...ids][0] : MIXED_OWNERS;
}

// --- Tâches jamais lues sur le serveur ---------------------------------------
// Sans réseau et sans lecture réussie, une liste vide ne veut pas dire « aucune
// tâche » : les écrans le disent avec cette phrase au lieu du texte « vide ».
export const TASKS_PENDING_TEXT = "Tes tâches s'afficheront dès que le réseau revient.";

// Repère « tâches lues » (voir lastUser.js) : { userId, hasRows }, ou null.
export function parseTasksRead(raw) {
  if (typeof raw !== "string") return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch (_err) {
    return null;
  }
  if (!value || typeof value.userId !== "string" || value.userId === "" || typeof value.hasRows !== "boolean") return null;
  return { userId: value.userId, hasRows: value.hasRows };
}

// Vrai si la liste `tasks` (la copie) ne permet pas de dire « aucune tâche ».
//   - une vraie tâche (`updated_at`, posé par le serveur seul) : la copie a été
//     remplie, repère ou pas ;
//   - repère absent ou d'un autre compte : jamais lue ;
//   - lue avec zéro tâche : vraiment vide ;
//   - lue avec des tâches qui ont disparu de la copie : copie perdue, sauf si
//     une suppression en file l'explique.
// Compte inconnu : on garde les textes habituels.
export function tasksNeverRead({ tasks, mark, userId, deletePending }) {
  if (!userId) return false;
  if (tasks.some((task) => task.updated_at)) return false;
  if (!mark || mark.userId !== userId) return true;
  return mark.hasRows && !deletePending;
}
