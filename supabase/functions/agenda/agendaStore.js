// Accès à la base de la fonction « agenda » : les deux tables de la migration
// 0008 (calendar_connections, calendar_oauth_states), et rien d'autre.
// Le client est fourni par index.ts (client Supabase avec la clé de service,
// la seule à avoir des droits sur ces tables). Ce fichier ne fait que
// construire les demandes : il ne décide rien, ne chiffre rien, n'écrit aucun
// journal.
//
// Règles :
//   - toute demande sur un compte porte sur CE compte (user_id) et ce
//     fournisseur ; seule la purge des vieux state porte sur tous, par date ;
//   - les deux « réservations » tiennent en UNE demande : la base ne peut donc
//     pas les accorder deux fois, même si deux appels arrivent ensemble
//       · claimState : marque le state « utilisé » s'il ne l'était pas ;
//       · claimRead  : note la lecture si la minute est passée ;
//   - une panne de la base devient une StoreError courte (opération, code).
//     Le texte renvoyé par la base n'est JAMAIS repris : il peut citer le
//     contenu d'une ligne.
import { PROVIDER } from "./agendaServerLogic.js";

const CONNECTIONS = "calendar_connections";
const STATES = "calendar_oauth_states";
const CONNECTION_COLUMNS = "user_id, provider, status, refresh_token_enc, key_version, granted_scopes, selected_calendars, last_read_at";

export class StoreError extends Error {
  constructor(operation, code) {
    super(`agenda, base : ${operation}`);
    this.name = "StoreError";
    this.kind = "store";
    this.operation = operation;
    this.code = typeof code === "string" && /^[A-Za-z0-9]{1,12}$/.test(code) ? code : null;
  }
}

export function createAgendaStore(client) {
  async function run(operation, query) {
    let result;
    try {
      result = await query;
    } catch {
      throw new StoreError(operation, null);
    }
    if (result?.error) throw new StoreError(operation, result.error.code);
    return result?.data ?? null;
  }
  const mine = (query, userId) => query.eq("user_id", userId).eq("provider", PROVIDER);

  return {
    // --- state ---------------------------------------------------------------
    async purgeStates(beforeIso) {
      await run("purge_states", client.from(STATES).delete().lt("created_at", beforeIso));
    },
    // Dates de création des state du compte depuis `sinceIso` (limite par heure).
    async stateTimes(userId, sinceIso) {
      const rows = await run("state_times", mine(client.from(STATES).select("created_at"), userId).gt("created_at", sinceIso));
      return (rows ?? []).map((row) => row.created_at);
    },
    // expires_at et created_at : valeurs par défaut de la base (10 minutes).
    async insertState({ stateHash, userId }) {
      await run("insert_state", client.from(STATES).insert({ state_hash: stateHash, user_id: userId, provider: PROVIDER }));
    },
    // La ligne réservée, ou null si le state est inconnu, déjà utilisé ou d'un autre compte.
    async claimState({ stateHash, userId, usedAt }) {
      const query = mine(client.from(STATES).update({ used_at: usedAt }).eq("state_hash", stateHash), userId).is("used_at", null);
      const rows = await run("claim_state", query.select("user_id, provider, expires_at"));
      return rows?.[0] ?? null;
    },
    async deleteStates(userId) {
      await run("delete_states", mine(client.from(STATES).delete(), userId));
    },

    // --- lien ----------------------------------------------------------------
    async loadConnection(userId) {
      return run("load_connection", mine(client.from(CONNECTIONS).select(CONNECTION_COLUMNS), userId).maybeSingle());
    },
    // Lien neuf ou refait : actif, et une lecture est permise tout de suite.
    async saveConnection({ userId, refreshTokenEnc, keyVersion, grantedScopes, selectedCalendars }) {
      await run("save_connection", client.from(CONNECTIONS).upsert({
        user_id: userId, provider: PROVIDER, status: "active", refresh_token_enc: refreshTokenEnc, key_version: keyVersion,
        granted_scopes: grantedScopes, selected_calendars: selectedCalendars, last_read_at: null,
      }, { onConflict: "user_id,provider" }));
    },
    // true si CET appel a obtenu la lecture. lastReadAt : la valeur lue juste avant.
    async claimRead({ userId, lastReadAt, cutoffIso, nowIso }) {
      const active = mine(client.from(CONNECTIONS).update({ last_read_at: nowIso }), userId).eq("status", "active");
      const free = lastReadAt === null ? active.is("last_read_at", null) : active.lte("last_read_at", cutoffIso);
      const rows = await run("claim_read", free.select("user_id"));
      return Array.isArray(rows) && rows.length === 1;
    },
    // Jeton mort chez Google : il est effacé (contrainte token_matches_status).
    async markNeedsReconnect(userId) {
      await run("mark_needs_reconnect", mine(client.from(CONNECTIONS).update({ status: "needs_reconnect", refresh_token_enc: null }), userId).eq("status", "active"));
    },
    async saveSelection(userId, selected) {
      await run("save_selection", mine(client.from(CONNECTIONS).update({ selected_calendars: selected }), userId));
    },
    // Même jeton, rechiffré avec la clé courante ; seulement si la ligne n'a pas changé de clé entre-temps.
    async saveToken({ userId, previousKeyVersion, refreshTokenEnc, keyVersion }) {
      const query = mine(client.from(CONNECTIONS).update({ refresh_token_enc: refreshTokenEnc, key_version: keyVersion }), userId);
      await run("save_token", query.eq("status", "active").eq("key_version", previousKeyVersion));
    },
    async deleteConnection(userId) {
      await run("delete_connection", mine(client.from(CONNECTIONS).delete(), userId));
    },
  };
}
