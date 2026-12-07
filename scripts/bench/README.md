# Banc de test

Fait tourner une **copie** de l'app dans un Chrome sans fenêtre, face à un **faux Supabase** local. Les essais n'utilisent jamais le vrai serveur. Rien à installer : Node et Chrome suffisent (`CHROME_PATH` si Chrome n'est pas à son emplacement habituel).

```
node scripts/bench/bench.js
```

Pour un seul scénario : `BENCH_ONLY=<nom>` (partie du nom de fichier), par exemple `BENCH_ONLY=enUnCoup node scripts/bench/bench.js`.

Le banc complet dure quelques minutes. Il se termine par le journal (entrées « ILLICITES », requêtes non gérées) ; chaque scénario finit par `→ OK` ou `→ ÉCHEC`. Les lignes « Failed to register a ServiceWorker » sont attendues : la copie n'a pas de service worker (voir plus bas).

## Règle : on ne modifie pas le banc pour le faire passer au vert

Quand un point du banc échoue, on cherche d'abord pourquoi. Si le banc semble attendre une chose fausse, on s'arrête et on demande : **aucune modification du banc pour le remettre au vert sans accord**, même pour « le rendre plus juste ». Aucun seuil ni aucune vérification n'est assoupli sans accord.

## Scénarios

Joués dans l'ordre alphabétique des fichiers de `scenarios/` :

| Fichier | Ce qu'il vérifie |
|---|---|
| `agenda.js` | Agenda Google (publication 1) : liaison, bandeau en lecture seule, copie locale (15 points, voir plus bas) |
| `baseLocale.js` | base locale : mise à niveau 2 → 3 dans le vrai IndexedDB de Chrome |
| `bilan.js` | « Bilan de la semaine » (en ligne, puis serveur coupé) |
| `capture.js` | saisie d'une tâche : hors-ligne tout de suite, second envoi pendant la capture, texte gardé, repère d'un autre compte, mention « Ajout en cours… » (10 points) |
| `enUnCoup.js` | chaque écran apparaît complet, sans état intermédiaire |
| `fermer.js` | « Fermer » sur chaque écran du menu (toujours vers « Aujourd'hui ») |
| `hier.js` | carte « Hier » (rien coché hier, aucune tâche à reprendre) |
| `horsLigne.js` | lectures sans réseau, session valide : mode avion, serveur muet, réseau lent, écriture en route (14 points) |
| `jamaisLue.js` | copie des tâches jamais lue : message au lieu des textes « vide », export sans fichier, retour du réseau (14 points) |
| `menu.js` | l'écran touché depuis le menu arrive menu compris, en un coup |
| `recuperer.js` | « Récupérer » d'une tâche d'une semaine passée |
| `reglagesBilan.js` | « Bilan du dimanche » (interrupteur et heure des Réglages, ouverture au toucher) |
| `retourAgenda.js` | page de retour de Google : adresse nettoyée, destination fixe, rien qui fuit |
| `routineBoutons.js` | boutons « Validé ? » de la routine du matin (alignement, écarts, 1 à 4 habitudes) |
| `smoke.js` | fumée (démarrage, accueil, création d'une tâche) |

## Ce que prouve le contrôle d'isolation

À chaque lancement, avant tout scénario (sinon le banc s'arrête) :

1. une requête vers un sous-domaine `*.supabase.co` atterrit chez le faux serveur ;
2. une requête vers une autre adresse externe (une IP et un nom en https) est détournée vers un piège local qui la refuse : rien ne sort de la machine ;
3. aucun service worker n'est actif dans la copie.

L'isolation est celle du navigateur : résolveur (`--host-resolver-rules`), proxy piège (`--proxy-server`) et adresse réécrite dans la copie.

## Faux Google et fausse fonction « agenda »

Le banc ne parle **jamais** à Google.

- **Faux écran d'accord** (`fakeGoogle.js`) : l'adresse réelle `https://accounts.google.com` est réécrite dans la copie vers `http://faux-google.supabase.co:<port>`. Ce nom en `*.supabase.co` est déjà envoyé au faux serveur par le résolveur : aucune nouvelle règle d'isolation. La préparation de la copie **échoue** s'il y reste une adresse Google réelle (`google.com`, `googleapis.com`, `googleusercontent.com`), dans les fichiers de l'app comme dans `vendor/`.
- Le faux écran d'accord renvoie le navigateur vers `<app>/agenda-retour.html`, selon le mode choisi par `fake.agenda.setConsent(…)` :
  - `full` : les deux cases cochées ;
  - `partial-list` : liste des agendas refusée ;
  - `partial-events` : événements refusés ;
  - `denied` : `access_denied` ;
  - `bad-state` : un state qui n'est pas celui envoyé.

  Une autre adresse de retour est refusée (`redirect_uri_mismatch`).
- **Fausse fonction** `POST /functions/v1/agenda` (`fakeAgenda.js`) : le contrat d'échange (actions `start`, `finish`, `status`, `calendars`, `events`, `unlink`, réponses et codes d'erreur, dont `429` avec l'en-tête `Retry-After` quand une limite est atteinte) est écrit en tête du fichier. La vraie fonction et l'app devront le suivre.
- **Données et pannes** :
  - `fake.agenda.link(userId, …)` : lien déjà fait, comme depuis un autre appareil ;
  - `setEvents(userId, […])` : événements, `day: 0` pour aujourd'hui, `1` pour demain ;
  - `killToken(userId)` : jeton mort, d'où « à reconnecter » ;
  - `expireStates()` : states expirés ;
  - `setMode("online" | "error" | "hang" | "down")` : pannes de la fonction seule ;
  - `setDelay(ms)` : fonction lente ;
  - `setRateLimit("events" | "start", secondes)` : limite atteinte, la fonction répond `429` avec `Retry-After`, jusqu'à `setRateLimit(action, null)` (elle ne compte pas les appels elle-même) ;
  - `failRevocation()` : Google ne confirme pas la révocation, « Délier » répond `revoked: false` ;
  - le hors-ligne de la page passe par `page.setOffline`.
- **Appels reçus** : `fake.agenda.calls` et `callsOf(action)` notent chaque appel, même sans réponse. `fake.agenda.googleHits` note chaque passage par le faux écran d'accord.

## Le journal : requête de la page ou tentative de Chrome

Tout ce qui sort vers une autre adresse arrive au piège, qui le **refuse toujours** et le journalise. À la fin du run, chaque refus est classé :

- **Page** : le nom d'hôte figure parmi ceux que la page a réellement demandés (relevés par CDP, `Network.requestWillBeSent`). C'est une entrée « ILLICITE » : **le banc échoue**. Seules échappent à ce compte les deux sondes voulues du contrôle d'isolation.
- **Chrome** : le piège a reçu l'hôte sans que la page l'ait demandé (mises à jour, comptes Google, contrôle des mots de passe…). Refusée aussi, elle est comptée et listée à part, sans faire échouer le banc.

Il n'existe **aucune liste d'hôtes autorisés** : le tri ne repose que sur ce que la page a demandé. Toute requête de la page vers un mauvais `Host` chez l'app ou le faux serveur est ILLICITE aussi. Le tri est testé : `journal.test.js` (sans Chrome) et, avec Chrome, le dernier test de `isolation.chrome.test.js`.

## Captures et mesures de mise en page

`scenarios/routineBoutons.js` mesure les boutons « Validé ? » de la routine du matin (alignement, écarts, hauteur tactile) à 320, 375 et 390 px, pour 1 à 4 habitudes (des lignes sont injectées dans la page : les habitudes ne sont pas configurables). Les règles sont dans `routineLayout.js`, testées sans Chrome. L'horloge de la PAGE est reculée jusqu'au jour voulu (mercredi, jeudi, dimanche) : jamais celle de la machine.

Avec `BENCH_CAPTURE_DIR=<dossier>` (et `BENCH_CAPTURE_LABEL=avant` ou `apres`), il écrit aussi des captures PNG et `<label>-mesures.json` dans ce dossier. Les captures sont prises avant les vérifications : une série « avant » est complète même si la mise en page est cassée.

`scenarios/reglagesBilan.js` vérifie l'interrupteur « Bilan du dimanche » (état par défaut, écriture, échec, serveur coupé, zone tactile à 320, 375 et 390 px), l'« Heure du bilan » et l'ouverture du Bilan au toucher d'une notification. Pour l'heure : 20:00 par défaut, un seul bouton « Enregistrer les heures » et une seule écriture, tout ou rien (19:30 et 23:01 refusés sans aucune requête, message sous le champ), bornes 20:00 et 23:00, champ vidé = NULL puis 20:00 affiché, champ grisé et conservé quand la case est décochée, serveur coupé à l'enregistrement (saisie gardée, nouvel essai). Le faux Supabase refuse comme la contrainte de la migration 0007 (400, code 23514). Il retire `PushManager` de la page, car sans service worker `navigator.serviceWorker.ready` ne répond jamais et l'écran Réglages resterait bloqué. Depuis la v43, il vérifie aussi qu'un enregistrement réussi (heures ou case) ne redessine ni ne relit l'écran, que la confirmation (« Ces paramètres sont enregistrés. », « Ce réglage est enregistré. ») s'affiche après une réussite seulement, jamais après un échec ou une heure refusée, et qu'elle disparaît à la modification suivante. Avec `BENCH_CAPTURE_DIR`, il écrit `reglages-<largeur>.png`, `reglages-coupe.png`, `reglages-erreur-<largeur>.png`, `reglages-heure-grisee.png`, `reglages-confirmation-heures-<largeur>.png` et `reglages-confirmation-interrupteur-<largeur>.png`.

`scenarios/fermer.js` vérifie le bouton « Fermer » de chaque écran du menu (Bilan, Historique, Réglages, aussi hors-ligne, Ma routine ouverte depuis le menu) : un seul par écran, plus de lien « ‹ Aujourd'hui », le même bouton partout (bas d'écran, pleine largeur, style crème, au moins 44 px à 320, 375 et 390 px, Ma routine aussi à 320 × 568). « Fermer » mène toujours à « Aujourd'hui » : depuis chaque écran, Réglages ou Historique → menu → Bilan, Bilan ouvert par une notification pendant les Réglages. Ma routine ouverte depuis les Réglages : « Passer pour aujourd'hui » et « Continuer » mènent aussi à « Aujourd'hui ». La routine du démarrage n'a pas de « Fermer ». Avec `BENCH_CAPTURE_DIR`, il écrit `fermer-<écran>-<largeur>.png`.

`scenarios/enUnCoup.js` (v44) vérifie, **image par image**, que chaque écran apparaît en un coup : Aujourd'hui ↔ Historique, Réglages, Bilan et Ma routine (menu, puis « Fermer »), réseau rapide puis lent (`fake.setDelay(1000)` : 1 s par requête). Une boucle `requestAnimationFrame` note ce qui est affiché à chaque image ; `frames.js` (testé sans Chrome par `frames.test.js`) refuse tout ce qui n'est ni l'écran de départ complet, ni l'écran d'arrivée complet, ni l'état « Chargement… » : titre seul, page vide, Aujourd'hui sans sa routine, Bilan avec « Chargement… », et tout saut de page une fois l'écran complet. Réseau lent : « Chargement… » une seule fois, vers 300 ms ; réseau rapide : jamais. Il vérifie aussi que les rendus qui ne changent pas d'écran (« Validé ? », synchronisation, retour au premier plan sur Aujourd'hui et sur le Bilan) n'affichent jamais « Chargement… », et qu'après la déconnexion d'un compte A puis la connexion d'un compte B, aucune tâche de A n'est visible, même un instant (relevé à chaque modification du DOM), ni présente dans la page. Le journal donne le temps de chaque changement d'écran. Avec `BENCH_CAPTURE_DIR`, il écrit `chargement-390.png`, `bilan-complet-390.png` et `aujourdhui-routine-390.png` (390 × 844).

`scenarios/menu.js` (v45) vérifie, image par image, le **menu** : un écran touché depuis le menu (Historique, Réglages, Bilan, Ma routine, et Réglages vers Bilan) apparaît menu compris, en un coup. Le menu reste ouvert jusqu'à ce que l'écran d'arrivée soit prêt, puis menu fermé et écran d'arrivée sont dans la même image ; jamais l'écran de départ sans son menu (`checkMenuTransition` dans `frames.js`, testée sans Chrome). Réseau à 0, 150 et 1000 ms (« Chargement… » vers 300 ms, menu compris). Il vérifie aussi l'entrée de l'écran où l'on est déjà, les gestes ignorés pendant l'attente (voile, bouton du menu, Échap, seconde entrée), ce qui est sous le doigt (le menu ou son voile, pas l'écran de dessous), un autre écran qui prend la place (notification, « Fermer »), la lecture en échec, le hors-ligne et « Sauvegarder mes tâches ». Il ne mesure pas l'état « pressé » (`:hover` / `:active` d'iOS). Écrit avant la correction : il échouait sur la v44 (menu refermé au toucher), il passe depuis la v45.

`scenarios/horsLigne.js` vérifie, **image par image**, que les lectures ne font pas attendre quand le réseau manque, la session restant valide. Il note pour chaque trajet la durée de « Chargement… » (de sa première image à l'écran complet) et le temps total depuis le toucher. En mode avion (`page.setOffline`) : Historique, Réglages, Bilan et « Fermer » en moins d'1 s, sans « Chargement… » ni lecture demandée au serveur. Serveur muet avec `navigator.onLine` vrai : la copie entre 1,8 et 3,5 s. Il vérifie aussi la réponse tardive (ni écran ni copie modifiés), l'écriture suivie d'une relecture lente, le retour du réseau (aucun doublon), l'absence de copie locale, le passage d'un compte A à un compte B, et le bandeau « Mode hors-ligne » à l'ouverture avec un jeton expiré (`navigator.onLine` forcé à faux et faux Supabase coupé : faute de service worker, le banc ne peut pas charger la page vraiment hors réseau). Écrit avant la correction : sur la v46, les points 1, 3, 4 et 7 échouaient (environ 7 s en mode avion). Les points 11 à 13 (réseau à 4 s par requête) vérifient qu'une lecture lancée pendant qu'une écriture est en route ne laisse pas l'ancien état à l'écran : « Validé ? » suivi d'un retour au premier plan, puis « Récupérer » et « Valider » suivis de la sortie de « À reprendre ». Écrits avant leur correction, ils échouaient. Le point 14 vérifie que le redessin fait à la fin des écritures n'a pas lieu quand un message d'erreur est affiché (il l'effacerait). Le point 7 (sans copie locale et hors-ligne) attend, depuis la v48, « Tes tâches s'afficheront dès que le réseau revient. » sur l'Historique, « Aujourd'hui » et le Bilan, au lieu des textes « vide » de la v46.

`scenarios/jamaisLue.js` vérifie la règle « message ou texte vide habituel » : copie jamais lue (copie et repère effacés, ou copie seule) et hors-ligne ; zéro tâche réellement lue ; copie remplie sans repère ; réseau lent, y compris au Bilan ; compte A puis B ; tâche ajoutée hors-ligne ; export (copie jamais lue : aucun fichier et « Sauvegarde impossible pour l'instant… Aucun fichier n'a été créé. », sans doublon avec la phrase des listes) ; retour du réseau (Historique redessiné, Bilan redessiné une seule fois, et seulement s'il montre le message et que rien n'occupe la personne), y compris après un jeton expiré (point 14). Sur la v47, avant la correction, 11 points sur 14 échouaient : seuls les points 3, 4 et 13 passaient.

Limites de ce comportement, acceptées :
- **Serveur en panne alors que le réseau est là** : même message, qui parle pourtant de réseau.
- **Réseau « revenu » mais pas encore utilisable** : pas de nouvel essai avant le prochain signal (retour au premier plan, nouveau signal de réseau, réouverture de l'écran).
- **VoiceOver** n'annonce pas toujours un `role="status"` inséré avec son texte ; ni le banc ni les tests ne le vérifient.

`scenarios/agenda.js` (Agenda Google, publication 1) a été **écrit avant le code de l'app**, puis l'app a été écrite pour le suivre. Depuis la v46, ses 15 points passent.

Les 15 points sont indépendants, avec un compte neuf chacun. Tous sont joués, puis le scénario échoue avec la liste de ceux qui ont échoué :

1. sans lien : aucun bandeau, aucun appel ;
2. lier : retour propre, un seul `finish`, toujours connecté ;
3. refus total ;
4. refus partiel ;
5. state mauvais, expiré ou réutilisé ;
6. bandeau dès la première image, sans saut, insensible aux pannes de la **fonction agenda** (lente, bloquée, coupée, en erreur), couleurs de `:root` ; l'entrée chronométrée passe l'écran « À reprendre » s'il apparaît ;
7. hors-ligne : l'appareil passe hors réseau (comme le mode avion, `page.setOffline`) une fois l'accueil affiché ; la dernière copie reste, aucun appel ;
8. « Reconnecter » d'au moins 44 px ;
9. titres hostiles ;
10. bascule Aujourd'hui / Demain (horloge de la page réglée sur hier 10:00, 19:59, 20:00 et 20:01, toujours dans le passé, pour que le jeton de session reste valable) ;
11. compte A puis compte B, déconnexion en ligne puis hors-ligne ;
12. délier ;
13. choix des agendas ;
14. lecture refusée par la limite du serveur (`429`) : la copie reste affichée, ou un message neutre sans copie ; ni erreur, ni rouge, ni nouvel essai en rafale ;
15. « status » lent (5 s) : les Réglages arrivent sans l'attendre, avec une ligne neutre, puis se mettent à jour sur place, avec un seul « status ».

**L'heure.** Après 20:00, l'app montre Demain (règle vérifiée par le point 10). Les points 6, 7, 9, 11 et 14 attendent les événements du jour : ils règlent donc l'horloge de la **page** (jamais celle de la machine) sur aujourd'hui à 14:00, posée sur chaque nouvelle page, et la remettent à zéro à la fin de chacun de ces points. Elle n'est **jamais dans le futur** (même raison que le point 10, le jeton de session) : avant 14:00, l'heure réelle est gardée, et elle est déjà avant 20:00. Le banc a été vérifié vert le soir (après 20:00) avec ce réglage ; un essai **avant 14:00** n'a pas été refait depuis.

Ses sélecteurs (`#agenda-block`, `.agenda-toggle`, `#agenda-settings`, etc.) forment le **contrat d'interface** que l'app suit. Ils sont écrits en tête du fichier.

## Ajouter un scénario

Un fichier `scenarios/<nom>.js` qui exporte `name` et `async run({ page, fake, appOrigin, log })`. Il lève une erreur s'il échoue. `page` fournit `goto`, `evaluate`, `waitFor`, `tapSelector`, `swipe`, `typeText`, `setOffline` ; `fake` donne les modes de panne (`setMode("online" | "hang" | "down" | "refuse400")`), un réseau lent (`setDelay(ms)`), la base (`fake.db`) et `seedUser`.

## Tests

- `node --test` lance les tests sans Chrome (verdict, drapeaux, copie, faux serveur, délai des commandes CDP).
- Chaque commande envoyée à Chrome (CDP) échoue au bout de 60 s sans réponse (`CDP_TIMEOUT_MS`, `chrome.js`) : un onglet figé fait échouer le scénario avec le nom de la commande, au lieu de bloquer le banc sans rien écrire (constaté une fois, pendant « Menu », sans reproduction).
- Les tests avec Chrome (le contrôle doit échouer sans le mappage `*.supabase.co`, ou avec un service worker) ne tournent que sur demande : `BENCH_CHROME=1 node --test scripts/bench/isolation.chrome.test.js`. Ignorés si Chrome est absent. La sonde 2 n'est testée qu'en logique pure : retirer le piège ferait réellement sortir des requêtes.

## Ce que le banc ne couvre PAS

- **Le service worker et le cache hors-ligne** : absents de la copie. Le démarrage à froid sans réseau et la mise à jour du cache ne sont pas testés ici. Le retour de Google (adresse avec paramètres, `agenda-retour.html`), que le service worker doit laisser au réseau, n'est donc pas vérifié dans un vrai navigateur : seulement hors navigateur, par `serviceWorkerOpen.test.js`. À essayer sur iPhone, dans l'app installée.
- **« Tout le serveur coupé, réseau présent »** pour l'agenda : le point 6 coupe seulement la fonction agenda, et le point 7 coupe le réseau de l'appareil. Le cas « Supabase entier injoignable alors que le navigateur est en ligne » n'est couvert par aucun point (mesuré une fois à la main : la lecture part après le dessin, échoue, et la copie reste).
- **Le toucher d'une notification** : le banc dépose lui-même la marque dans la boîte aux lettres et simule le message du service worker. Il vérifie ce que fait l'app, pas le service worker (`serviceWorkerOpen.test.js`, hors navigateur) ni iOS.
- **https** : la copie parle en `http` au faux serveur.
- **Le rendu iPhone** : zones d'écran, rebond, flou, clavier. Chrome émule un écran étroit et des événements tactiles, ce n'est pas Safari.

Un test réussi au banc n'est pas un test iPhone.
