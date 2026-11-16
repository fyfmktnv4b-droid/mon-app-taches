import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Migration 0008 (liaison Google Agenda). Pas de Postgres dans les tests du
// dépôt : on vérifie le texte des scripts que l'on colle dans Supabase.
// L'exécution réelle a été essayée à part, sur un PostgreSQL local en mémoire
// (PGlite, hors du dépôt) ; le contrôle 0008_verify.sql reste la preuve sur
// le vrai projet.
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const sql = (path) => read(path).split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");

const migration = sql("./migrations/0008_calendar.sql");
const rawMigration = read("./migrations/0008_calendar.sql");
const rollback = sql("./rollback/0008_rollback.sql");
const verify = read("./checks/0008_verify.sql");

const TABLES = ["calendar_connections", "calendar_oauth_states"];

// Colonnes déclarées dans « create table if not exists <table> ( ... ); ».
function columnsOf(table) {
  const body = migration.match(new RegExp(`create table if not exists ${table} \\(([\\s\\S]*?)\\n\\);`));
  assert.ok(body, `create table ${table} introuvable`);
  return body[1].split("\n").map((l) => l.trim())
    .filter((l) => l && !/^(constraint|primary key|check)\b/.test(l) && /^[a-z_]+ /.test(l))
    .map((l) => l.split(" ")[0]);
}

// Instructions SQL du script, une par « ; » final.
const statements = (text) => text.split(/;\s*\n/).map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);

test("0008 : calendar_connections a exactement les colonnes prévues (selected_calendars, sans calendar_list)", () => {
  assert.deepEqual(columnsOf("calendar_connections"), [
    "user_id", "provider", "status", "refresh_token_enc", "key_version", "granted_scopes",
    "selected_calendars", "last_read_at", "created_at", "updated_at",
  ]);
  assert.doesNotMatch(migration, /\bcalendar_list\b/);
  assert.doesNotMatch(migration, /(?<!selected_)\bcalendars\b/, "plus aucune colonne nommée « calendars »");
});

test("0008 : chaque colonne citée par une contrainte existe dans sa table", () => {
  for (const table of TABLES) {
    const columns = new Set(columnsOf(table));
    const body = migration.match(new RegExp(`create table if not exists ${table} \\(([\\s\\S]*?)\\n\\);`))[1];
    const checks = [...body.matchAll(/check \(([\s\S]*?)\)\s*(?:,|$)/g)].map((m) => m[1]).join(" ");
    const words = new Set(checks.match(/\b[a-z_]+\b/g));
    const known = new Set(["and", "or", "in", "is", "not", "null", "cardinality", "char_length", "interval",
      "minutes", "google", "active", "needs_reconnect", "a", "f"]);
    for (const w of words) {
      if (known.has(w)) continue;
      assert.ok(columns.has(w), `${table} : la contrainte cite « ${w} », absent des colonnes`);
    }
  }
});

test("0008 : calendar_oauth_states a les colonnes prévues, l'expiration calculée par la base", () => {
  assert.deepEqual(columnsOf("calendar_oauth_states"),
    ["state_hash", "user_id", "provider", "created_at", "expires_at", "used_at"]);
  assert.match(migration, /expires_at timestamptz not null default \(now\(\) \+ interval '10 minutes'\)/);
  assert.match(migration, /expires_at <= created_at \+ interval '10 minutes'/);
  assert.match(migration, /state_hash ~ '\^\[0-9a-f\]\{64\}\$'/);
});

test("0008 : le commentaire d'en-tête dit « une ligne par compte et par fournisseur »", () => {
  assert.match(rawMigration, /une ligne par compte et par fournisseur/);
  assert.doesNotMatch(rawMigration, /une ligne par compte qui a lié/);
  assert.match(migration, /primary key \(user_id, provider\)/);
});

test("0008 : RLS sans politique, aucun droit pour anon ni authenticated, droits explicites pour service_role", () => {
  for (const table of TABLES) {
    assert.match(migration, new RegExp(`alter table ${table} enable row level security;`));
    assert.match(migration, new RegExp(`revoke all on table ${table} from anon, authenticated;`));
    assert.match(migration, new RegExp(`grant select, insert, update, delete on table ${table} to service_role;`));
  }
  assert.doesNotMatch(migration, /create policy/i);
  assert.doesNotMatch(migration, /grant [^;]* to [^;]*\b(anon|authenticated|public)\b/i);
  assert.doesNotMatch(migration, /security definer/i);
});

test("0008 : suppression d'un compte en cascade, jeton jamais en clair ni sans statut cohérent", () => {
  assert.equal((migration.match(/references auth\.users\(id\) on delete cascade/g) ?? []).length, 2);
  assert.match(migration, /refresh_token_enc text,/);
  assert.doesNotMatch(migration, /\brefresh_token\b(?!_enc)/);
  assert.match(migration, /check \(\(status = 'active'\) = \(refresh_token_enc is not null\)\)/);
});

test("0008 : relançable, dans une transaction, et ne touche que ses deux tables", () => {
  assert.match(migration, /^begin;/m);
  assert.match(migration, /^commit;/m);
  const drop = migration.indexOf("drop trigger if exists calendar_connections_set_updated_at");
  const create = migration.indexOf("create trigger calendar_connections_set_updated_at");
  assert.ok(drop >= 0 && create > drop, "le trigger est supprimé avant d'être recréé");
  for (const s of statements(migration)) {
    if (s === "begin" || s === "commit") continue;
    assert.match(s, /^(create table if not exists|create index if not exists|alter table|revoke|grant|drop trigger if exists|create trigger|comment on)\b/, s);
    assert.match(s, /\bcalendar_(connections|oauth_states)\b/, `instruction hors des deux tables : ${s}`);
    assert.doesNotMatch(s, /^alter table (?!calendar_)/);
  }
  assert.doesNotMatch(migration, /\bdrop table\b|\btruncate\b|\bdelete from\b|\bupdate \w+ set\b/i);
});

test("0008 : le retour en arrière supprime les deux tables, rien d'autre, dans une transaction", () => {
  assert.deepEqual(statements(rollback), [
    "begin",
    "drop table if exists calendar_oauth_states",
    "drop table if exists calendar_connections",
    "commit",
  ]);
});

test("0008 : le retour en arrière donne l'ordre : délier d'abord, puis l'app, puis supprimer la fonction, puis le script", () => {
  // Commentaires relus bout à bout : une phrase peut être coupée sur deux lignes.
  const notes = read("./rollback/0008_rollback.sql").replace(/\n--\s*/g, " ").replace(/\s+/g, " ");
  const steps = ["0. Délier l'agenda depuis les Réglages AVANT de remettre l'ancienne app en ligne",
    "1. remettre en ligne une version de l'app sans agenda", "2. supprimer la fonction « agenda »",
    "3. seulement alors, ce script"].map((s) => notes.indexOf(s));
  assert.ok(steps.every((i) => i >= 0), `étapes introuvables : ${JSON.stringify(steps)}`);
  assert.deepEqual([...steps].sort((a, b) => a - b), steps, "étapes dans le désordre");
  assert.match(notes, /elle n'a plus de bouton Délier/);
  // Une seule règle pour la fonction : la supprimer (ni « désactiver », ni « laisser »).
  assert.doesNotMatch(notes, /désactiver|laisser en place|peut rester/i);
});

test("0008 : la vérification est en lecture seule et couvre tables, colonnes, contraintes, droits et lignes", () => {
  assert.doesNotMatch(sql("./checks/0008_verify.sql"), /^\s*(insert|update|delete|alter|drop|create|grant|revoke|truncate)\b/im);
  for (const label of ["prérequis set_updated_at()", "table ", "colonnes ", "contraintes ",
    "suppression d''un compte (", "trigger calendar_connections_set_updated_at",
    "index calendar_oauth_states_user_created", "RLS activée sur ", "politiques sur ",
    "droits ", "lignes dans "]) {
    assert.ok(verify.includes(`'${label}`), label);
  }
  for (const role of ["anon", "authenticated", "service_role"]) assert.ok(verify.includes(`'${role}'`), role);
  assert.match(verify, /selected_calendars text\[\] NON NULL/);
});
