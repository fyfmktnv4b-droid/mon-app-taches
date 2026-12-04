import { supabase } from "./supabaseClient.js";
import { requireServer } from "./authGate.js";

// Mode avion (navigator.onLine faux, fiable dans ce sens) : une LECTURE échoue
// tout de suite, sans requête ; l'appelant prend la copie locale. Sinon le SDK
// réessaie pendant ~7 s avant d'échouer. Les écritures ne sont pas concernées.
function requireNetwork() {
  if (globalThis.navigator?.onLine === false) throw new Error("Hors-ligne.");
}

export async function createTasksFromLines(rawText) {
  requireServer();
  const lines = rawText.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return [];
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  if (!user) throw new Error("Session expirée, reconnecte-toi.");
  const rows = lines.map((text) => ({ user_id: user.id, text }));
  const { data, error } = await supabase.from("tasks").insert(rows).select();
  if (error) throw error;
  return data;
}

export async function listTasks() {
  requireServer();
  requireNetwork();
  const { data, error } = await supabase
    .from("tasks")
    .select("*")
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data;
}

export async function setTag(id, tagName, value) {
  requireServer();
  const { error } = await supabase.from("tasks").update({ [tagName]: value }).eq("id", id);
  if (error) throw error;
}

// Plusieurs colonnes d'une tâche dans une seule requête (donc ensemble ou pas
// du tout), ex. important et important_since.
export async function setFields(id, fields) {
  requireServer();
  const { error } = await supabase.from("tasks").update(fields).eq("id", id);
  if (error) throw error;
}

export async function setReminderTime(id, reminderTime) {
  requireServer();
  const { error } = await supabase.from("tasks").update({ reminder_time: reminderTime }).eq("id", id);
  if (error) throw error;
}

export async function setDone(id, done, completedAt = done ? new Date().toISOString() : null) {
  requireServer();
  const { error } = await supabase
    .from("tasks")
    .update({ done, completed_at: completedAt })
    .eq("id", id);
  if (error) throw error;
}

export async function deleteTask(id) {
  requireServer();
  const { error } = await supabase.from("tasks").delete().eq("id", id);
  if (error) throw error;
}
