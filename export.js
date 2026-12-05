export function tasksToExportJson(tasks) {
  if (tasks.length === 0) return "[]";
  return JSON.stringify(tasks, null, 2);
}

// Export complet : tâches + routines quotidiennes. Un objet à deux clés plutôt
// qu'un tableau, pour que le format puisse encore s'étendre.
export function fullExportJson(tasks, routines) {
  return JSON.stringify({ tasks, routines }, null, 2);
}

// Message propre à la sauvegarde (les listes ont leur propre phrase).
export const EXPORT_PENDING_TEXT = "Sauvegarde impossible pour l'instant : tes tâches ne sont pas encore chargées. Aucun fichier n'a été créé.";

// Sauvegarde. Copie jamais lue : aucun fichier (un fichier « vide » ferait croire
// à une sauvegarde) et renvoie faux. Sinon `download(json)` et renvoie vrai.
export async function exportBackup({ loadTasks, isNeverRead, loadRoutines, download }) {
  const tasks = await loadTasks();
  if (await isNeverRead(tasks)) return false;
  download(fullExportJson(tasks, await loadRoutines()));
  return true;
}
