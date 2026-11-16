-- Vérification de la migration 0008 (lecture seule : ne modifie rien).
--
-- À lancer dans le SQL Editor de Supabase, avant ET après la migration (et
-- après un retour en arrière). Une ligne par contrôle, avec le résultat
-- attendu APRÈS la migration :
--   prérequis set_updated_at()                    -> présente
--   table calendar_connections                    -> présente
--   colonnes calendar_connections                 -> user_id uuid NON NULL, provider text NON NULL
--     défaut 'google'::text, status text NON NULL défaut 'active'::text,
--     refresh_token_enc text nullable, key_version smallint NON NULL défaut 1,
--     granted_scopes text[] NON NULL défaut '{}'::text[],
--     selected_calendars text[] NON NULL défaut '{}'::text[], last_read_at
--     timestamptz nullable, created_at timestamptz NON NULL défaut now(),
--     updated_at timestamptz NON NULL défaut now()
--   contraintes calendar_connections              -> calendar_connections_key_version,
--     calendar_connections_pkey, calendar_connections_provider,
--     calendar_connections_sizes, calendar_connections_status,
--     calendar_connections_token_length, calendar_connections_token_matches_status,
--     calendar_connections_user_id_fkey
--   suppression d'un compte (calendar_connections) -> en cascade
--   trigger calendar_connections_set_updated_at   -> présent
--   table calendar_oauth_states                   -> présente
--   colonnes calendar_oauth_states                -> state_hash text NON NULL, user_id
--     uuid NON NULL, provider text NON NULL défaut 'google'::text, created_at
--     timestamptz NON NULL défaut now(), expires_at timestamptz NON NULL défaut
--     (now() + '00:10:00'::interval), used_at timestamptz nullable
--   contraintes calendar_oauth_states             -> calendar_oauth_states_hash,
--     calendar_oauth_states_lifetime, calendar_oauth_states_pkey,
--     calendar_oauth_states_provider, calendar_oauth_states_user_id_fkey
--   suppression d'un compte (calendar_oauth_states) -> en cascade
--   index calendar_oauth_states_user_created      -> présent
--   pour CHACUNE des deux tables :
--     RLS activée                                 -> oui
--     politiques                                  -> 0
--     droits anon                                 -> aucun
--     droits authenticated                        -> aucun
--     droits service_role                         -> DELETE, INSERT, SELECT, UPDATE
--                                                    (d'autres en plus : sans danger)
--     lignes                                      -> 0 juste après la migration
-- Avant la migration (et après un retour en arrière), les tables, le trigger
-- et l'index affichent « absente » ou « absent » : c'est normal. Le prérequis
-- set_updated_at() doit être « présente » dans tous les cas.

select 'prérequis set_updated_at()' as controle,
       case when to_regprocedure('public.set_updated_at()') is null then 'ABSENTE'
            else 'présente' end as resultat

union all
select 'table ' || t,
       case when to_regclass('public.' || t) is null then 'absente' else 'présente' end
from unnest(array['calendar_connections', 'calendar_oauth_states']) as t

union all
select 'colonnes ' || table_name,
       string_agg(column_name || ' '
                  || case when data_type = 'ARRAY' then ltrim(udt_name, '_') || '[]'
                          when data_type = 'timestamp with time zone' then 'timestamptz'
                          else data_type end
                  || case when is_nullable = 'YES' then ' nullable' else ' NON NULL' end
                  || coalesce(' défaut ' || column_default, ''),
                  ', ' order by ordinal_position)
from information_schema.columns
where table_schema = 'public' and table_name in ('calendar_connections', 'calendar_oauth_states')
group by table_name

union all
-- contype 'n' (NOT NULL enregistré comme contrainte, depuis PostgreSQL 18)
-- est écarté : les NOT NULL sont déjà dans la ligne « colonnes », et le
-- résultat reste le même quelle que soit la version de PostgreSQL.
select 'contraintes ' || conrelid::regclass::text,
       string_agg(conname, ', ' order by conname)
from pg_constraint
where contype <> 'n'
  and conrelid in (select oid from pg_class
                   where relnamespace = 'public'::regnamespace
                     and relname in ('calendar_connections', 'calendar_oauth_states'))
group by conrelid

union all
select 'suppression d''un compte (' || conrelid::regclass::text || ')',
       case confdeltype when 'c' then 'en cascade' else 'NON EN CASCADE' end
from pg_constraint
where contype = 'f'
  and conrelid in (select oid from pg_class
                   where relnamespace = 'public'::regnamespace
                     and relname in ('calendar_connections', 'calendar_oauth_states'))

union all
select 'trigger calendar_connections_set_updated_at',
       case when exists (select 1 from pg_trigger
                         where tgname = 'calendar_connections_set_updated_at'
                           and not tgisinternal)
            then 'présent' else 'absent' end

union all
select 'index calendar_oauth_states_user_created',
       case when to_regclass('public.calendar_oauth_states_user_created') is null
            then 'absent' else 'présent' end

union all
select 'RLS activée sur ' || relname,
       case when relrowsecurity then 'oui' else 'NON' end
from pg_class
where relnamespace = 'public'::regnamespace
  and relname in ('calendar_connections', 'calendar_oauth_states')

union all
select 'politiques sur ' || t,
       case when to_regclass('public.' || t) is null then 'table absente'
            else (select count(*)::text from pg_policies
                  where schemaname = 'public' and tablename = t) end
from unnest(array['calendar_connections', 'calendar_oauth_states']) as t

union all
-- Droits RÉELS du rôle (donnés directement ou hérités), pas seulement ceux
-- que l'utilisateur du SQL Editor a le droit de voir.
select 'droits ' || r || ' sur ' || t,
       case when to_regclass('public.' || t) is null then 'table absente'
            else coalesce((select string_agg(p, ', ' order by p)
                           from unnest(array['DELETE', 'INSERT', 'REFERENCES', 'SELECT',
                                             'TRIGGER', 'TRUNCATE', 'UPDATE']) as p
                           where has_table_privilege(r, 'public.' || t, p)), 'aucun') end
from unnest(array['calendar_connections', 'calendar_oauth_states']) as t,
     unnest(array['anon', 'authenticated', 'service_role']) as r

union all
-- Compte via query_to_xml pour que la requête reste valide quand la table
-- n'existe pas (une référence directe échouerait avant la migration).
select 'lignes dans ' || t,
       case when to_regclass('public.' || t) is null then 'table absente'
            else (regexp_match(query_to_xml('select count(*) as n from public.' || t,
                                            false, true, '')::text,
                               '<n>(\d+)</n>'))[1] end
from unnest(array['calendar_connections', 'calendar_oauth_states']) as t;
