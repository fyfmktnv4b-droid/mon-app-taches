-- Mon App Tâches — migration 0008 : liaison Google Agenda (publication 1)
--
-- Deux tables, réservées à la fonction serveur « agenda » (Edge Function) :
--   - calendar_connections : une ligne par compte et par fournisseur
--     (aujourd'hui : Google seulement). Le jeton de reconnexion n'y est JAMAIS
--     en clair : la fonction le chiffre (AES-GCM) avec une clé gardée dans les
--     secrets Supabase, hors de la base. Une copie volée de la base ne suffit
--     donc pas à lire un agenda. Le droit « liste des agendas » n'a pas de
--     colonne : la fonction le déduit de granted_scopes.
--   - calendar_oauth_states : les « state » de la liaison, à usage unique,
--     valables 10 minutes, liés au compte. Seule leur empreinte SHA-256 est
--     gardée, en hexadécimal minuscule. Une ligne utilisée reste (used_at) :
--     elle sert à limiter le nombre de liaisons par heure ; la fonction efface
--     les lignes de plus d'un jour.
--
-- Accès : RLS activée et AUCUNE politique, droits retirés à anon et à
-- authenticated. L'app ne peut ni lire ni écrire ces tables ; seule la
-- fonction, avec la clé service (rôle service_role), y accède. Les droits de
-- service_role sont donnés ici explicitement, sans compter sur les droits par
-- défaut du projet. Aucune ligne n'existe tant que personne n'a lié son
-- agenda. Supprimer un compte supprime ses lignes.
-- Aucune table existante n'est modifiée. Prérequis : la fonction
-- set_updated_at() de la migration 0001.
--
-- Idempotente : la relancer ne change rien.
-- ORDRE : à appliquer et vérifier AVANT la fonction « agenda » et AVANT l'app
-- de la publication 1. Sans ces tables, la fonction répond en erreur et l'app
-- garde « Lier » sans effet ; rien d'autre n'est touché.
-- Retour en arrière : supabase/rollback/0008_rollback.sql
-- Vérification : supabase/checks/0008_verify.sql (avant ET après)

begin;

-- ---------------------------------------------------------------------------
-- calendar_connections
-- ---------------------------------------------------------------------------

create table if not exists calendar_connections (
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null default 'google',
  status text not null default 'active',
  refresh_token_enc text,          -- jeton chiffré par la fonction ; NULL quand il est mort
  key_version smallint not null default 1,
  granted_scopes text[] not null default '{}',
  selected_calendars text[] not null default '{}', -- identifiants des agendas choisis
  last_read_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),  -- géré par trigger
  primary key (user_id, provider),
  constraint calendar_connections_provider check (provider in ('google')),
  constraint calendar_connections_status check (status in ('active', 'needs_reconnect')),
  -- Un lien actif a toujours un jeton ; un lien « à reconnecter » n'en a plus.
  constraint calendar_connections_token_matches_status
    check ((status = 'active') = (refresh_token_enc is not null)),
  constraint calendar_connections_token_length check (char_length(refresh_token_enc) <= 4096),
  constraint calendar_connections_key_version check (key_version >= 1),
  constraint calendar_connections_sizes
    check (cardinality(granted_scopes) <= 10 and cardinality(selected_calendars) <= 50)
);

alter table calendar_connections enable row level security;
revoke all on table calendar_connections from anon, authenticated;
grant select, insert, update, delete on table calendar_connections to service_role;

drop trigger if exists calendar_connections_set_updated_at on calendar_connections;
create trigger calendar_connections_set_updated_at
before update on calendar_connections
for each row
execute function set_updated_at();

comment on table calendar_connections is
  'Liaison d''agenda par compte et par fournisseur. Réservée à la fonction agenda (clé service) : RLS sans politique.';
comment on column calendar_connections.refresh_token_enc is
  'Jeton de reconnexion chiffré (AES-GCM, clé hors base, version key_version). Jamais en clair.';

-- ---------------------------------------------------------------------------
-- calendar_oauth_states
-- ---------------------------------------------------------------------------

create table if not exists calendar_oauth_states (
  state_hash text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null default 'google',
  created_at timestamptz not null default now(),
  -- Calculée par la base, pas par la fonction : aucun écart d'horloge possible.
  expires_at timestamptz not null default (now() + interval '10 minutes'),
  used_at timestamptz,
  constraint calendar_oauth_states_hash check (state_hash ~ '^[0-9a-f]{64}$'),
  constraint calendar_oauth_states_provider check (provider in ('google')),
  constraint calendar_oauth_states_lifetime
    check (expires_at > created_at and expires_at <= created_at + interval '10 minutes')
);

create index if not exists calendar_oauth_states_user_created
  on calendar_oauth_states (user_id, created_at);

alter table calendar_oauth_states enable row level security;
revoke all on table calendar_oauth_states from anon, authenticated;
grant select, insert, update, delete on table calendar_oauth_states to service_role;

comment on table calendar_oauth_states is
  'State OAuth de la liaison d''agenda : empreinte SHA-256, usage unique, 10 minutes. Réservée à la fonction agenda.';

commit;
