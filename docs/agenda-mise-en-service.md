# Mise en service de l'agenda Google (publication 1)

Guide pas à pas, à suivre dans l'ordre. Ce dépôt est **public** : aucun
secret, aucune adresse personnelle n'y est écrit, et aucun secret n'est collé
dans une conversation. Les valeurs passent par le presse-papiers du Mac
(`pbcopy`, `pbpaste`).

Dans les commandes, remplacer à la main ce qui est entre chevrons :

- `<référence du projet>` : l'identifiant du projet Supabase (la partie avant
  `.supabase.co` dans l'adresse du projet) ;
- `<adresse de l'app>` : l'adresse https de l'app publiée, sans barre finale ;
- `<origine de l'app>` : la même, réduite à `https://hôte` (sans chemin) ;
- `<clé publique>` : la clé `sb_publishable_…` écrite dans `supabaseClient.js`
  (publique par conception).

Une commande marquée **« à vérifier »** n'a pas pu être confirmée dans la
documentation officielle au moment de l'écriture : vérifier sa syntaxe avant
de la lancer.

---

## Avant de commencer

- Sauvegarder ses tâches : dans l'app, menu → **Sauvegarder mes tâches**.
- Le client OAuth existe dans la console Google, avec comme adresse de
  redirection autorisée, au caractère près : `<adresse de l'app>/agenda-retour.html`.
- Le dépôt local est à jour et propre (`git status` : rien à valider), sur la
  version qui sera publiée.

---

## a. Ordre de mise en service

### 1) Les cinq secrets

Supabase → **Edge Functions** → **Secrets** (page « Edge Function Secrets »).
Pour chaque secret : **Key** = le nom, **Value** = la valeur **collée**
(Cmd+V), sans espace ni guillemets, puis **Save**. Seuls les rôles Owner et
Administrator du projet peuvent créer ou supprimer ces secrets.

Les cinq noms, et ce qu'ils contiennent, sont dans la section **c**.

La clé de chiffrement `AGENDA_TOKEN_KEY_V1` se génère directement dans le
presse-papiers, sans s'afficher :

```
openssl rand -base64 32 | tr -d '\n' | pbcopy
```

`tr -d '\n'` retire le retour à la ligne invisible qu'`openssl` ajoute à la
fin. Coller aussitôt dans **Value**, puis copier autre chose pour vider le
presse-papiers.

Ne pas utiliser `supabase secrets set NOM=valeur` pour ces secrets : la valeur
resterait écrite dans l'historique du Terminal.

`SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY` sont fournis par Supabase : ne
rien créer pour eux.

### 2) Le SQL (migration 0008)

Supabase → **SQL Editor** → nouvelle requête, pour chacun des trois fichiers
(Terminal, depuis le dossier du projet) :

1. **Vérification avant** :
   ```
   pbcopy < supabase/checks/0008_verify.sql
   ```
   Coller, **Run**. Attendu : les tables, le trigger et l'index sont
   « absente » / « absent » ; le prérequis `set_updated_at()` est
   « présente ». S'il est « ABSENTE » : ne pas continuer.
2. **Migration** :
   ```
   pbcopy < supabase/migrations/0008_calendar.sql
   ```
   Coller dans une nouvelle requête, **Run**. Elle est dans une transaction
   (tout ou rien) et peut être relancée sans rien changer.
3. **Vérification après** : de nouveau `0008_verify.sql`. Attendu : la liste
   écrite en tête du fichier (les deux tables présentes, RLS activée, aucune
   politique, aucun droit pour `anon` ni `authenticated`, 0 ligne).

### 3) Le déploiement de la fonction `agenda`

La fonction est déployée **depuis la version actuelle du dépôt** : elle
contient des corrections faites après les premiers essais (notamment : une
demande coupée par son minuteur compte dans le budget de temps de Google).
Une ancienne copie ne convient pas.

Les **six fichiers** du dossier `supabase/functions/agenda/` partent
**ensemble** : `index.ts`, `agendaHandler.js`, `agendaStore.js`,
`agendaServerLogic.js`, `googleProvider.js`, `tokenCrypto.js`. Jamais les
fichiers `*.test.js`.

Avec la CLI Supabase :

1. Installer la CLI : `brew install supabase/tap/supabase` (**à vérifier**).
2. Se connecter (ouvre le navigateur) :
   ```
   supabase login
   ```
3. Relier le dossier au projet :
   ```
   supabase link --project-ref <référence du projet>
   ```
4. Déployer, **SANS `--no-verify-jwt`** :
   ```
   supabase functions deploy agenda
   ```
   La CLI demande une confirmation (réponse par défaut : non) : répondre oui.
   Sans Docker, elle passe d'elle-même par l'API de Supabase.

La vérification JWT de la passerelle reste ainsi activée (c'est le réglage par
défaut, `verify_jwt = true`). Elle accepte aussi la clé publique de l'app :
elle ne prouve donc pas qu'une personne est connectée. C'est pourquoi la
fonction vérifie elle-même la session à chaque appel.

Après le déploiement, dans Supabase → **Edge Functions** → `agenda` :

- onglet **Code** : les six fichiers sont là, avec ces noms exacts. Que la CLI
  envoie bien d'elle-même les cinq fichiers importés par `index.ts` est
  **à vérifier** ici ;
- dans les détails de la fonction, la vérification JWT est **activée**
  (intitulé exact **à vérifier**).

### 4) Les contrôles

**Sans session** : attendu `401`.

```
curl -sS -i -X POST "https://<référence du projet>.supabase.co/functions/v1/agenda"
```

**Clé publique seule** : attendu `401`.

```
curl -sS -i -X POST "https://<référence du projet>.supabase.co/functions/v1/agenda" \
  -H "Authorization: Bearer <clé publique>" \
  -H "apikey: <clé publique>" \
  -H "Content-Type: application/json" \
  -d '{"action":"status"}'
```

`-i` affiche le code (première ligne, par exemple `HTTP/2 401`) et le texte de
la réponse (dernière ligne). Un `401` peut venir de la passerelle (texte JSON
avec `"message"`) ou de la fonction (`{"error":"unauthorized"}`) : les deux
sont bons. Un `200` serait grave : ne pas continuer.

**Session valide** : attendu `200`. Ce contrôle passe par l'app, il se fait
donc **juste après l'étape 5** : ouvrir l'app sur le Mac, se connecter, menu
→ **Réglages**. La section Agenda doit dire « Pas encore lié. L'app peut
afficher tes événements du jour, en lecture seule. », et non « L'état de
Google Agenda n'est pas disponible pour l'instant. ». Dans Supabase → Edge
Functions → `agenda` → **Logs** : une ligne `agenda_request` avec
`"action":"status"` et `"httpStatus":200`.

### 5) Le push de l'app

Seulement après l'accord pour le push GitHub. Puis, sur iPhone, dans l'app
installée sur l'écran d'accueil : fermer complètement l'app et la rouvrir,
deux fois, et vérifier la version affichée sur l'accueil.

---

## b. Le contrôle CORS, avant tout essai iPhone

Avant d'ouvrir l'app sur iPhone, vérifier que la demande préalable du
navigateur (« preflight », requête `OPTIONS`) passe la passerelle avec la
vérification JWT activée :

```
curl -sS -i -X OPTIONS "https://<référence du projet>.supabase.co/functions/v1/agenda" \
  -H "Origin: <origine de l'app>" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: authorization, apikey, content-type"
```

Attendu :

- code `204` ;
- `access-control-allow-origin: <origine de l'app>` ;
- `access-control-allow-methods: POST, OPTIONS`.

Contrôle en plus : avec un autre site comme origine
(`-H "Origin: https://example.test"`), attendu `403`.

**Si la passerelle refuse** la demande préalable (par exemple un `401` avec
un texte JSON qui réclame `apikey` ou `authorization`) : l'app ne pourra pas
appeler la fonction depuis le navigateur. Solution de repli : déployer la
fonction **sans** `verify_jwt` ; la fonction garde sa propre vérification de
session. C'est une décision à prendre **avec le propriétaire du projet,
jamais seul** : elle change aussi ce que montrent les contrôles `401`.

---

## c. Les cinq secrets

Les **noms** seulement ; leurs valeurs ne sont jamais écrites ici.

| Nom | Contenu |
|---|---|
| `GOOGLE_CLIENT_ID` | l'identifiant du client OAuth créé dans la console Google |
| `GOOGLE_CLIENT_SECRET` | le secret de ce client |
| `AGENDA_REDIRECT_URI` | `<adresse de l'app>/agenda-retour.html` : en https, sans paramètre, au caractère près celle déclarée chez Google |
| `APP_ORIGIN` | `<origine de l'app>` : exactement l'origine de l'adresse ci-dessus, sinon la fonction refuse de démarrer |
| `AGENDA_TOKEN_KEY_V1` | la clé de chiffrement des jetons, 32 octets en base64 (voir a.1) |

Ne jamais changer la valeur de `AGENDA_TOKEN_KEY_V1` une fois des agendas
liés : les jetons déjà chiffrés deviendraient illisibles. Une rotation
**ajoute** `AGENDA_TOKEN_KEY_V2`.

---

## d. Retour en arrière

Dans cet ordre :

1. **« Délier » dans l'app**, pour chaque compte lié : Réglages → Agenda →
   « Délier » → « Oui, délier ». Cela révoque le jeton chez Google et efface la
   ligne du compte. Si cette étape est oubliée, les jetons restent valables
   chez Google jusqu'à leur expiration (7 jours en mode « Test ») ; on peut
   aussi retirer l'accès depuis les réglages de sécurité du compte Google.
2. **Revenir sur une app sans agenda**, avec un **nouveau** numéro de version
   (`CACHE_VERSION` et `APP_VERSION` montent ensemble, jamais en arrière), en
   **gardant `DB_VERSION` à 3** dans `storage.js` : la table locale de l'agenda
   reste, sans danger. Puis publier (après accord pour le push).
3. **Supprimer la fonction** `agenda` :
   ```
   supabase functions delete agenda
   ```
   (projet relié par `supabase link` ; la CLI demande une confirmation, réponse
   par défaut : non). Ou dans le tableau de bord : Edge Functions → `agenda`.
4. **Le SQL** : `pbcopy < supabase/rollback/0008_rollback.sql`, coller dans
   le SQL Editor, **Run** ; puis `0008_verify.sql` : les deux tables
   « absente ».
5. **Supprimer les cinq secrets** : Edge Functions → Secrets (bouton exact
   **à vérifier**). Avec la CLI : `supabase secrets unset <NOM>`, syntaxe
   **à vérifier**.
6. **Supprimer le client OAuth** dans la console Google (chemin exact
   **à vérifier**).

**`DB_VERSION` ne descend jamais**, même lors d'un retour en arrière : une
base déjà ouverte en version 3 refuserait de s'ouvrir avec une version plus
basse.

---

## e. Avant la vente

À traiter avant de vendre l'app :

- **Limite par compte sur `status` et `calendars`** : aujourd'hui, seules les
  liaisons (par heure) et les lectures d'événements (par minute) sont
  limitées. Il faut une nouvelle colonne, donc une nouvelle migration
  (peut-être `0009`) : une migration déjà appliquée ne se réécrit jamais.
- **Dépôt** : remplacer ce dépôt public par un **nouveau dépôt privé**.
- **Limites connues de la publication 1** :
  - les événements « toute la journée » (et ceux de 24 h ou plus) ne sont pas
    montrés ;
  - après un démarrage hors réseau, l'agenda n'est pas relu au retour du
    réseau : il attend le prochain retour au premier plan ou la prochaine
    arrivée sur « Aujourd'hui » ;
  - un deuxième appareil n'apprend qu'il faut « Reconnecter » qu'à sa première
    lecture refusée.
