import { supabase } from "./supabaseClient.js";
import { requireServer } from "./authGate.js";
import { getCachedTasks } from "./storage.js";
import { readMarker, markTasksRead } from "./lastUser.js";

// Mode avion (navigator.onLine faux, fiable dans ce sens) : une LECTURE échoue
// tout de suite, sans requête ; l'appelant prend la copie locale. Sinon le SDK
// réessaie pendant ~7 s avant d'échouer. Les écritures ne sont pas concernées.
function requireNetwork() {
  if (globalThis.navigator?.onLine === false) throw new Error("Hors-ligne.");
}

// Plafond de la lecture des tâches. Un réseau « en ligne » mais inutilisable ne
// fait pas échouer la lecture, il la fait attendre : au-delà, on l'annule et
// sync.js prend la copie locale. Une réponse arrivée après est perdue (elle ne
// touche ni l'écran ni la copie).
const READ_TIMEOUT_MS = 2000;
// Quand la copie ne peut pas remplacer le serveur : elle est vide, ou une
// écriture réussie n'a pas encore été relue (la copie ne la contient pas ; la
// montrer ferait « disparaître » la tâche, et on la ressaisirait).
const LONG_READ_TIMEOUT_MS = 10000;

// Au-delà, une écriture sans réponse ne compte plus comme « en route » : sur un
// réseau muet, les lectures reviennent à 2 s. L'écriture, elle, n'est ni
// plafonnée ni annulée.
const IN_FLIGHT_MAX_MS = 10000;

// En mémoire seulement (perdu à la fermeture de l'app).
let writes = 0; // écritures réussies
let writesRead = 0; // celles dont la dernière lecture rendue tient compte
let reads = 0; // numéro de la dernière lecture lancée
let lastAnswered = 0; // numéro de la plus récente lecture rendue
const inFlight = new Set(); // écritures parties, sans réponse : { since }

// Toute écriture passe ici : « en route » tant qu'elle n'a pas répondu, « à
// relire » seulement si elle a réussi.
async function tracked(send) {
  const mark = { since: Date.now() };
  inFlight.add(mark);
  try {
    const result = await send();
    writes += 1;
    return result;
  } finally {
    inFlight.delete(mark);
  }
}

// Vrai si une écriture récente est en route ; les marques trop vieilles sont retirées.
function writingNow() {
  for (const mark of inFlight) {
    if (Date.now() - mark.since >= IN_FLIGHT_MAX_MS) inFlight.delete(mark);
  }
  return inFlight.size > 0;
}

async function hasLocalCopy() {
  try {
    return (await getCachedTasks()).length > 0;
  } catch (_err) {
    return false;
  }
}

export async function createTasksFromLines(rawText) {
  requireServer();
  const lines = rawText.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return [];
  return tracked(async () => {
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError) throw userError;
    if (!user) throw new Error("Session expirée, reconnecte-toi.");
    const rows = lines.map((text) => ({ user_id: user.id, text }));
    const { data, error } = await supabase.from("tasks").insert(rows).select();
    if (error) throw error;
    return data;
  });
}

export async function listTasks() {
  requireServer();
  requireNetwork();
  const read = ++reads;
  const account = readMarker()?.userId ?? null;
  const writesAtStart = writes;
  const quick = !writingNow() && writesAtStart === writesRead && (await hasLocalCopy());
  // L'annulation arrête aussi les nouvelles tentatives du SDK.
  const abort = new AbortController();
  let timer;
  const tooSlow = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("timeout"));
      abort.abort();
    }, quick ? READ_TIMEOUT_MS : LONG_READ_TIMEOUT_MS);
  });
  let answer;
  try {
    answer = await Promise.race([
      supabase.from("tasks").select("*").order("created_at", { ascending: true }).abortSignal(abort.signal),
      tooSlow,
    ]);
  } finally {
    clearTimeout(timer);
  }
  const { data, error } = answer;
  if (error) throw error;
  // Dépassée : porte refermée, autre compte, ou lecture plus récente déjà rendue.
  requireServer();
  if (read < lastAnswered || account !== (readMarker()?.userId ?? null)) throw new Error("Lecture dépassée.");
  lastAnswered = read;
  writesRead = Math.max(writesRead, writesAtStart);
  markTasksRead(account, data.length);
  return data;
}

export async function setTag(id, tagName, value) {
  requireServer();
  await tracked(async () => {
    const { error } = await supabase.from("tasks").update({ [tagName]: value }).eq("id", id);
    if (error) throw error;
  });
}

// Plusieurs colonnes d'une tâche dans une seule requête (donc ensemble ou pas
// du tout), ex. important et important_since.
export async function setFields(id, fields) {
  requireServer();
  await tracked(async () => {
    const { error } = await supabase.from("tasks").update(fields).eq("id", id);
    if (error) throw error;
  });
}

export async function setReminderTime(id, reminderTime) {
  requireServer();
  await tracked(async () => {
    const { error } = await supabase.from("tasks").update({ reminder_time: reminderTime }).eq("id", id);
    if (error) throw error;
  });
}

export async function setDone(id, done, completedAt = done ? new Date().toISOString() : null) {
  requireServer();
  await tracked(async () => {
    const { error } = await supabase
      .from("tasks")
      .update({ done, completed_at: completedAt })
      .eq("id", id);
    if (error) throw error;
  });
}

export async function deleteTask(id) {
  requireServer();
  await tracked(async () => {
    const { error } = await supabase.from("tasks").delete().eq("id", id);
    if (error) throw error;
  });
}
