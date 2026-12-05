import { test } from "node:test";
import assert from "node:assert/strict";
import { tasksToExportJson, fullExportJson, exportBackup, EXPORT_PENDING_TEXT } from "./export.js";

test("tasksToExportJson serializes the task list as pretty JSON", () => {
  const tasks = [{ id: "a", text: "Test", urgent: true, important: false }];
  const json = tasksToExportJson(tasks);
  assert.deepEqual(JSON.parse(json), tasks);
  assert.ok(json.includes("\n"), "expected pretty-printed (multi-line) JSON");
});

test("tasksToExportJson handles an empty list", () => {
  assert.equal(tasksToExportJson([]), "[]");
});

test("fullExportJson bundles tasks and routines under separate keys", () => {
  const tasks = [{ id: "a", text: "Test" }];
  const routines = [{ local_date: "2026-10-14", checks: { wake: true } }];
  const parsed = JSON.parse(fullExportJson(tasks, routines));
  assert.deepEqual(parsed, { tasks, routines });
});

test("fullExportJson keeps empty lists as empty arrays", () => {
  assert.deepEqual(JSON.parse(fullExportJson([], [])), { tasks: [], routines: [] });
});

// --- Sauvegarde sur une copie jamais lue --------------------------------------

function backup({ neverRead, tasks = [] }) {
  const files = [];
  const asked = [];
  const done = exportBackup({
    loadTasks: async () => tasks,
    isNeverRead: async (list) => { asked.push(list); return neverRead; },
    loadRoutines: async () => [{ local_date: "2026-12-01", checks: {} }],
    download: (json) => files.push(json),
  });
  return { done, files, asked };
}

test("copie jamais lue : aucun fichier, et le message propre à la sauvegarde", async () => {
  const { done, files, asked } = backup({ neverRead: true });
  assert.equal(await done, false);
  assert.deepEqual(files, [], "aucun fichier ne doit être créé");
  assert.deepEqual(asked, [[]], "la règle porte sur les tâches lues");
  assert.equal(EXPORT_PENDING_TEXT, "Sauvegarde impossible pour l'instant : tes tâches ne sont pas encore chargées. Aucun fichier n'a été créé.");
});

test("copie connue : un fichier, au même contenu qu'avant", async () => {
  const tasks = [{ id: "a", text: "Pain", updated_at: "2026-12-01T10:00:00Z" }];
  const { done, files } = backup({ neverRead: false, tasks });
  assert.equal(await done, true);
  assert.deepEqual(files, [fullExportJson(tasks, [{ local_date: "2026-12-01", checks: {} }])]);
});
