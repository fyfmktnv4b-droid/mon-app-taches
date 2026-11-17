// Fonction serveur « agenda » (Edge Function Supabase, moteur Deno) : liaison
// Google Agenda en lecture seule, publication 1.
//
// Ce fichier ne fait que brancher : il lit les réglages, crée le client de la
// base, puis passe chaque demande à agendaHandler.js, qui décide de tout
// (CORS, session, actions, limites) et qui est testé sous Node avec un faux
// Google et une fausse base. index.ts lui-même tourne sous Deno et n'est pas
// exécuté par les tests : ils relisent son texte.
//
// Fichiers à déployer ensemble (tous dans ce dossier) : index.ts,
// agendaHandler.js, agendaStore.js, agendaServerLogic.js, googleProvider.js,
// tokenCrypto.js.
//
// DÉPLOIEMENT (à la main) :
//   supabase functions deploy agenda --project-ref <réf>
//   SANS `--no-verify-jwt` : la passerelle de Supabase garde son contrôle
//   (verify_jwt, activé par défaut). Ce contrôle accepte aussi la clé publique
//   de l'app : il ne prouve donc pas qu'une personne est connectée. C'est
//   pourquoi la session est vérifiée ICI, à chaque appel, par getClaims.
//
// Réglages (Edge Functions > Secrets), jamais écrits dans le dépôt :
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET : le client créé dans la console Google ;
//   AGENDA_REDIRECT_URI : <adresse de l'app>/agenda-retour.html, au caractère
//     près celle déclarée chez Google ;
//   APP_ORIGIN : l'origine de cette même adresse (https://hôte, sans chemin) ;
//     seule cette page peut appeler la fonction ;
//   AGENDA_TOKEN_KEY_V1 : clé de chiffrement, 32 octets en base64
//     (openssl rand -base64 32 | pbcopy). Rotation : ajouter AGENDA_TOKEN_KEY_V2.
//   SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont fournis par Supabase.
//
// Contrôles après le déploiement :
//   1. appel sans session                 -> 401 ;
//   2. appel avec la seule clé publique   -> 401 (notre propre vérification) ;
//   3. session valide, action « status »  -> 200 ;
//   4. depuis la page d'un autre site     -> 403, sans permission CORS.
import { createClient } from "npm:@supabase/supabase-js@2.115.0";
import { createAgendaHandler, readConfig } from "./agendaHandler.js";
import { logLine } from "./agendaServerLogic.js";
import { createAgendaStore } from "./agendaStore.js";
import { createGoogleProvider } from "./googleProvider.js";
import { importKeyring, keysFromEnv } from "./tokenCrypto.js";

type Handler = (request: Request) => Promise<Response>;

// Seule sortie vers les journaux : des lignes déjà filtrées par logLine.
const log = (line: string) => console.log(line);

async function build(): Promise<Handler> {
  const env = Deno.env.toObject();
  const config = readConfig(env);
  const keyring = await importKeyring(keysFromEnv(env));
  // Client « de service » : il ne garde aucune session et ne sert qu'à deux
  // choses, vérifier le jeton reçu et lire ou écrire les deux tables de l'agenda.
  const admin = createClient(config.supabaseUrl, config.serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return createAgendaHandler({
    appOrigin: config.appOrigin,
    getClaims: (token: string) => admin.auth.getClaims(token),
    store: createAgendaStore(admin),
    provider: createGoogleProvider({
      clientId: config.googleClientId,
      clientSecret: config.googleClientSecret,
      redirectUri: config.redirectUri,
      fetchFn: (input: string, init: RequestInit) => fetch(input, init),
    }),
    keyring,
    now: () => new Date(),
    log,
  });
}

// Construit au premier appel, puis gardé. Un réglage manquant : chaque appel
// répond 500 avec un code court dans le journal, et l'essai est refait au suivant.
let ready: Promise<Handler> | null = null;

Deno.serve(async (request: Request) => {
  try {
    ready ??= build();
    const handle = await ready;
    return await handle(request);
  } catch (err) {
    ready = null;
    const code = (err as { code?: unknown } | null)?.code;
    log(logLine("agenda_error", { outcome: "not_ready", kind: typeof code === "string" ? code : "unexpected" }));
    return new Response(JSON.stringify({ error: "server_error" }), {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }
});
