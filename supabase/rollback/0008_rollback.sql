-- Retour en arrière de supabase/migrations/0008_calendar.sql
--
-- Supprime les deux tables de la liaison d'agenda, avec leur contenu : tous
-- les jetons de reconnexion (chiffrés) et tous les state. Plus aucun agenda
-- n'est lié. Aucune autre table n'est touchée (tâches, réglages, routines) ;
-- la fonction set_updated_at() reste (elle sert à d'autres tables).
-- « if exists » : sans danger si rien n'existe ou si le script est lancé
-- deux fois.
-- ATTENTION, ordre :
--   0. Délier l'agenda depuis les Réglages AVANT de remettre l'ancienne app en
--      ligne (elle n'a plus de bouton Délier). Délier révoque le jeton chez
--      Google et efface la ligne du compte ;
--   1. remettre en ligne une version de l'app sans agenda (nouveau numéro de
--      version : CACHE_VERSION et APP_VERSION montent ensemble) ;
--   2. supprimer la fonction « agenda » (tableau de bord Supabase, Edge
--      Functions). Sans ses tables, elle ne sert plus à rien ; la garder
--      laisserait en ligne, pour rien, un point d'entrée qui détient le secret
--      du client Google et la clé de chiffrement ;
--   3. seulement alors, ce script.
-- Si l'étape 0 a été oubliée, les jetons effacés ici restent valables chez
-- Google jusqu'à leur expiration (7 jours en mode « Test ») ; on peut aussi
-- retirer l'accès depuis les réglages de sécurité de son compte Google.
-- Rangé hors de supabase/migrations/ pour qu'aucun outil ne l'applique
-- automatiquement.
-- Vérification : supabase/checks/0008_verify.sql (les deux tables « absente »).

begin;

drop table if exists calendar_oauth_states;
drop table if exists calendar_connections;

commit;
