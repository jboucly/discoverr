# Contexte et points en suspens

Ce fichier sert à reprendre le projet dans une nouvelle session : d'où il vient, ce qui a été décidé et pourquoi, ce qui est vérifié ou non, et ce qui reste à faire. Le fonctionnement est décrit dans [README.md](README.md) (anglais) et [README_fr.md](README_fr.md), l'architecture et les règles dans [CLAUDE.md](CLAUDE.md).

*Rédigé le 14/10/2026, à la fin de la session de création (v2), puis complété le même soir après le premier test local contre les vrais services.*

---

## D'où vient le projet

discoverr est né dans le repo **media-server** de Julien (`/Users/jboucly/Projets/Perso/media-server`). C'est la stack Docker qui le déploie.

**L'environnement de production :**
- Docker tourne dans un **container LXC Proxmox**, avec l'IP locale `192.168.1.33`. La stack est gérée par **Portainer** via l'éditeur web : il ne lit pas de `.env`, les variables sont saisies dans l'interface de Portainer.
- `/mnt/media` est un montage du PVE, visible en `65534:65534` et en 777 dans le LXC. On ne peut pas changer ses propriétaires depuis le LXC. L'écriture en UID 1000 fonctionne.
- Musique : `/mnt/media/Musiques`, vu par Plex sous `/media/Musiques`. Il contient :
  - `Lossless/`, avec un L majuscule ;
  - `Standard/` ;
  - des sous-dossiers par genre, importés dans Plex pour faire des playlists ;
  - `pickarr/`, le dossier du pickarr principal, qui reçoit aussi par défaut les titres aimés ;
  - `Decouvertes/`, réservé à discoverr.
- Données des containers : `/opt/appdata/<service>` (bind mounts en 1000:1000).
- **Plex** est en `network_mode: host`. Les containers le joignent via `host.docker.internal:32400` (`extra_hosts: host-gateway`).
- Les services de la stack sont décrits dans le [CLAUDE.md de media-server](../media-server/CLAUDE.md) :
  - gluetun (Mullvad WireGuard) ;
  - qBittorrent et **slskd**, qui passent tous les deux par le VPN, slskd étant joignable à `http://gluetun:5030` ;
  - cloudflared, avec un seul tunnel et plusieurs routes ;
  - Plex, l'*arr stack, **pickarr** et **pickarr-discovery**.
- Accès extérieur par **Cloudflare Tunnel + Cloudflare Access** (One-time PIN), déjà en place pour pickarr (demander le lien à ton admin).

**pickarr** est l'application d'un ami, dhmetha : <https://gitlab.com/dhmetha/pickarr>. Un clone local existe dans `../pickarr`. Image : `registry.gitlab.com/dhmetha/pickarr:unetha`.

**Ce qu'on a appris de pickarr :**
- Son cookie de session est `Secure` en production. Son interface ne marche donc qu'en HTTPS : la connexion échoue en `http://IP:8090`.
- C'est ce qui a motivé le cookie `Secure` conditionnel de discoverr.

---

## Décisions et pourquoi

| Décision | Raison |
|---|---|
| **Instance pickarr dédiée** (`pickarr-discovery`, qui n'écrit que dans `Musiques/Decouvertes`) | pickarr n'a qu'un seul dossier de sortie. Isoler les découvertes garantit que le ménage ne peut rien supprimer d'autre. |
| Lien **YouTube Music** envoyé à pickarr | pickarr n'accepte que des liens Spotify, YouTube ou SoundCloud. Il retrouve ensuite les tags Deezer et essaie Soulseek en premier. |
| ~~**Last.fm**~~ puis **ListenBrainz** comme source de goûts | Last.fm était le choix de départ, car Julien y scrobblait déjà. Le 04/12/2026, l'API Last.fm est devenue payante : toutes les méthodes répondent `403 Pro Required (33)`. Julien a choisi ListenBrainz, gratuit et ouvert, plutôt que Last.fm Pro. |
| ❤️ = note Plex **10** (configurable) | Plexamp range les ❤️ dans la playlist intelligente « ❤️ Tracks ». La valeur exacte de la note est à confirmer. |
| Les titres aimés sont **déplacés** dans un dossier choisi par profil, puis la note est remise | Demande de Julien. Plex peut voir un fichier déplacé comme un nouvel élément et perdre la note. |
| 30 titres par semaine, suppression après **1 semaine** | Demande de Julien, comme Spotify. |
| Le ménage se fait **après** la mise à jour de la nouvelle playlist | Demande de Julien. |
| **NestJS 11 + Fastify** et **Vue 3 + Vite** | Julien maîtrise les deux. La v1 était un script Node avec une page HTML. |
| SQLite via **`node:sqlite`** (intégré à Node 22) | Aucune dépendance native à compiler sous Alpine. Contrepartie : l'avertissement « expérimental » est masqué au démarrage. |
| Versions **figées** (Nest 11.2.7, vue-router 4, Vite 7, TypeScript 5.9.3…) | Nest 12, vue-router 5, pinia 4 et TypeScript 7 venaient de sortir : leurs API ne sont pas maîtrisées. |
| Seuls les secrets, URLs et chemins sont dans l'environnement ; le reste est en base | Tout se règle dans l'interface. `LASTFM_USER` et `DRY_RUN` ne servent qu'au premier démarrage. |
| Cookie `Secure` **seulement en HTTPS** | Pour éviter le problème de pickarr en HTTP sur le réseau local. |
| Notifications d'échec sur **Discord** | Demande de Julien : être prévenu si Plex est injoignable ou si quelque chose échoue. |
| Image publique sur **GHCR** | Demande de Julien. |

---

## Ce qui a été vérifié, et ce qui ne l'a pas été

**Vérifié :**
- Types : `tsc --noEmit` dans l'API, `vue-tsc` dans le front.
- Image Docker : elle se construit, est marquée *healthy*, sert le front et l'API, et demande le mot de passe.
- Authentification : mauvais mot de passe, limite de 5 essais, cookie, clé d'API, en-tête anti-CSRF.
- Validations : cron, dossier des aimés placé dans `Decouvertes`, suppression d'un profil qui a encore des semaines ouvertes, actions refusées selon l'état de la semaine.
- **Cycle complet contre un faux Plex et un faux pickarr, sur de vrais fichiers :**
  - validation, téléchargement, playlist ;
  - ménage : le titre ❤️ est déplacé et sa note remise, le titre « Garder » est déplacé, le titre non aimé est supprimé avec sa pochette et ses dossiers vides ;
  - les fichiers hors `Decouvertes` ne sont pas touchés ;
  - après un redémarrage en plein téléchargement, la reprise se fait automatiquement sans renvoyer les titres à pickarr.
- La recherche YouTube Music fonctionne en vrai.
- Captures de toutes les pages, en bureau et en mobile.

**Vérifié en local contre les vrais services (14/10/2026 au soir) :**
- Lancement depuis le Mac avec `api/.env` (voir [api/.env.example](api/.env.example)) : `npm run build && npm start` dans `api/` (aujourd'hui `pnpm build && pnpm start`), base et dossier de musique factice sous `appdata/local/`.
- **Last.fm réel** (compte `jboucly`, 1 548 écoutes) : environ 97 graines, 55 titres similaires, 35 à 39 de nouveaux artistes. La sélection colle aux goûts (drum & bass, phonk). Durée d'une simulation : environ 2 min, surtout la recherche YouTube Music.
- **Plex réel** (`192.168.1.33:32400`) : joignable, détection des titres déjà présents en bibliothèque.
- **pickarr réel** : un lancement réel accidentel a envoyé 38 picks au pickarr **principal** (`:8090`), annulés à la main ; 1 titre a été importé dans `Musiques/pickarr` avant l'annulation. Une annulation compte comme un pick terminé, donc l'attente s'arrête normalement. Le lancement a ensuite échoué à l'étape playlist, car `Decouvertes` n'est pas dans une bibliothèque Plex. **Ne pas pointer `PICKARR_URL` vers le pickarr principal hors simulation.**
- **Doublons de versions corrigés :** la clé d'un titre ignore désormais la version (« (VIP) », « - Remix », « (Mixed) »…), y compris face à la bibliothèque Plex, et les extraits de mix DJ « (Mixed) » sont écartés (`common/text.ts`). Les clés stockées avant ce changement gardaient la version : sans effet tant qu'aucune base de production n'existe.

**Non vérifié :**
- [x] **ListenBrainz réel sur le compte de Julien** (04/12/2026, base jetable, Plex non consulté) : l'import Last.fm (3 998 écoutes) a mis environ 1 h 40 à devenir lisible par l'API. 3 069 écoutes ont un MBID, 128 artistes sur 174 ont un genre. Résultat : 100 graines, 110 titres similaires, 75 de nouveaux artistes, 39 titres en 64 s ; 54 % de drum & bass et 18 % de phonk, cohérent avec les goûts de Julien. Défaut vu : un titre « nouvel artiste » peut être crédité à un artiste déjà écouté (« Netsky feat. Darrison », pour l'artiste similaire Darrison).
- [ ] **ListenBrainz réel** : limites de débit sur plusieurs profils.
- [ ] **Plex réel**, en particulier :
  - `DELETE /playlists/{id}/items` puis `PUT` pour vider et remplir la playlist. Si ça ne marche pas, l'étape échoue avec une alerte Discord ;
  - la note des ❤️ Plexamp, supposée à 10 ;
  - le comportement réel après un déplacement : la note est-elle perdue ?
  - `emptyTrash` après suppression.
- [ ] **pickarr réel** : forme des réponses (`libraryFile` relatif au dossier de bibliothèque), comportement avec `autoImport` et en cas de conflit.
- [ ] **Profils avec un jeton Plex d'utilisateur géré** : playlists et notes sur un autre compte.
- [ ] La CI GitHub Actions n'a jamais tourné.

---

## Points en suspens

### Avant le premier déploiement
> **Déployé le 15/10/2026** sur le LXC via Portainer (image `ghcr.io/jboucly/discoverr:latest`, publique), avec `pickarr-discovery`. Première simulation réussie le 15/10 à 21:11 (profil renommé « Julien »). Page État au vert ; slskd réparé par un `docker restart` (gluetun recréé par la mise à jour de la stack). Premier vrai lancement réussi le 15/10 à 21:42 : 21 picks, 20 importés (surtout FLAC via Soulseek, 2 en AAC via YouTube, 1 échec), playlist créée. Un titre (« Machete - A.M.C Remix ») n'a pas été retrouvé dans Plex : corrigé ensuite (`162fac5`). Reste : le premier ménage au cycle du 19/10, avec des ❤️ posés d'ici là.

- [x] **Push** sur `github.com/jboucly/discoverr` (les commits sont locaux). Laisser la CI publier l'image, puis passer le package `discoverr` en **Public** dans les réglages du package GitHub.
- [x] **Licence :** GPL-3.0 (fichier `LICENSE`), parce que l'image embarque `ytmusic-api`, sous GPL-3.0.
- [ ] **Dans media-server**, le dossier `discoverr/` a été déplacé ici. Le compose de media-server référence seulement l'image. Il reste à commiter ce retrait dans media-server, et à mettre à jour son `CLAUDE.md`, qui pointe encore vers `discoverr/README.md` et `discoverr/CLAUDE.md`.
- [ ] **Sur le LXC :**
  ```bash
  mkdir -p /mnt/media/Musiques/Decouvertes /opt/appdata/pickarr-discovery /opt/appdata/discoverr
  chown 1000:1000 /opt/appdata/pickarr-discovery /opt/appdata/discoverr
  ```
  Ajouter ensuite `Musiques/Decouvertes` à la bibliothèque Musique de Plex.
- [ ] **Variables Portainer :** `DISCOVERR_PASSWORD`, `DISCOVERR_API_KEY` (facultative), `DISCOVERY_PICKARR_API_KEY` (une clé différente de celle du pickarr principal), `LISTENBRAINZ_USER`, `LISTENBRAINZ_TOKEN`, `PLEX_TOKEN`.
- [ ] **Écoutes :** envoyer les écoutes Plexamp à ListenBrainz avec `multi-scrobbler` (source Plex, client ListenBrainz), puis vérifier qu'elles arrivent.
- [x] **Premier lancement en simulation** (actif par défaut au premier démarrage), page **État** au vert, puis désactiver la simulation dans Réglages.

### À demander à dhmetha (pickarr)
- [x] Champ `subfolder` sur `POST /api/picks` : mergé le 14/10/2026 (MR !1), **pas encore dans l'image** `unetha` (construite le 08/10, sans CI : dhmetha la pousse à la main). Le sous-dossier est créé **sous la bibliothèque de pickarr** (`..` refusé) : avec le pickarr principal, les découvertes iront dans `Musiques/pickarr/Decouvertes`. Julien accepte que le ménage y supprime, à condition d'un accord explicite. Bascule une fois l'image publiée :
  1. `PICKARR_URL=http://pickarr:8080`, `PICKARR_API_KEY` du principal ;
  2. `PICKARR_SUBFOLDER=Decouvertes`, `PICKARR_LIBRARY_SUBDIR=pickarr`, `DISCOVERY_SUBDIR=pickarr/Decouvertes` ;
  3. `ALLOW_DELETE_IN_PICKARR_LIBRARY=true` (sans elle, le ménage ne supprime rien et la page État est en rouge) ;
  4. vérifier que `Musiques/pickarr/Decouvertes` est vu par Plex, puis supprimer `pickarr-discovery` du compose.
- [ ] Éventuellement : une option pour un cookie non `Secure` en HTTP local.

### Idées d'évolution proposées, non choisies
- **Webhooks Plex** (Plex Pass) : détecter un ❤️ tout de suite et déplacer le titre sans attendre le ménage.
- Bouton **« Ajouter à ma bibliothèque »** pour garder un titre immédiatement.
- **Filtres de goûts** (suite) : limiter la durée, écarter les lives et remixes. (L'exclusion de genres est faite, voir plus bas.)
- **Métriques Prometheus** (`/api/metrics`) pour Grafana.
- Playlist **« Radar »** : nouvelles sorties des artistes gardés.

### Fait depuis
- **Passage à ListenBrainz** (04/12/2026) : l'API Last.fm répond `403 Pro Required (33)` à toutes les méthodes, publiques comprises. `integrations/listenbrainz.service.ts` remplace `lastfm.service.ts` et garde le même algorithme de sélection par genres. Ce qui change :
  - **écoutes copiées en local** (table `listens`) : les stats ListenBrainz se calculent sur des périodes calendaires (`month` = le mois précédent) et ne gardent que les 1 000 premiers éléments. Elles ne permettent donc ni les fenêtres glissantes de 1, 3 et 12 mois, ni la question « déjà écouté ? » (l'ancien `userplaycount`). À chaque lancement, seules les nouvelles écoutes sont récupérées ; si le total diffère de `listen-count` (import d'historique, suppression), tout est resynchronisé ;
  - **similarité** via ListenBrainz Labs (`similar-recordings`, `similar-artists`, scores ramenés entre 0 et 1 par graine). Seules les écoutes reconnues par MusicBrainz (MBID) servent de graines ;
  - **titres d'un nouvel artiste** : `/1/popularity/top-recordings-for-artist`, qui exige un jeton, d'où la variable obligatoire `LISTENBRAINZ_TOKEN` ;
  - **genres** : tags MusicBrainz via `/1/metadata/artist` (par lots de 50, mis en cache 90 jours). L'ancien cache Last.fm est vidé et de nouveaux alias ont été ajoutés (« drift phonk » → phonk…) ;
  - le profil s'appuie sur `listenbrainz_user` (colonne renommée, l'ancien nom est conservé). Les variables deviennent `LISTENBRAINZ_USER` et `LISTENBRAINZ_TOKEN`. `LASTFM_API_KEY` ne reste que pour pickarr, de façon facultative ;
  - **vérifié le 04/12/2026 contre les vraies API**, sur un compte public (`ansh`, 41 579 écoutes, dans une base jetable) : synchronisation complète en 42 pages, 92 graines, 30 titres dont 9 de nouveaux artistes, en 53 s ; 48 s au lancement suivant (écoutes et tags en cache, les appels de similarité restent). Deux corrections en sont sorties : `similar-recordings` renvoie `artist_credit_mbids: null`, donc l'artiste est retrouvé par `/1/metadata/recording` (par lots) ; les fenêtres de 1, 3 et 12 mois se calent sur la dernière écoute, pour qu'un compte inactif depuis un an ait encore des favoris. Environ 43 % des écoutes de ce compte n'ont pas de genre (artistes peu tagués sur MusicBrainz) ;
  - test manuel de la qualité (sans le compte de Julien) : artistes similaires à Kordhell → DVRST, Hensonn, PlayaPhonk ; à Netsky → Pendulum, Sub Focus, Camo & Krooked ; titres similaires à « Air I Breathe » → Metrik, Dimension.
- **Diversité des genres** (10/11/2026) : après plusieurs semaines, Julien ne recevait que de la drum & bass. Il en écoute beaucoup, mais il aime aussi d'autres genres. La cause : les 40 graines étaient les plus écoutées, les scores de similarité s'additionnaient, et les « nouveaux artistes » venaient du top 3 mois. Désormais (`integrations/genres.ts`, `lastfm.service.ts`) :
  - le genre principal de chaque artiste est son premier tag Last.fm qui est un genre (on ignore « seen live », les décennies, les nationalités…) ; les orthographes et les sous-genres sont fusionnés (dnb, neurofunk, liquid → drum and bass) ; les tags sont mis en cache 90 jours dans `artist_tags` ;
  - graines (40), favoris (20), nouveaux artistes (25) et titres choisis sont répartis par genre, avec des quotas ∝ `poids^(1 − diversité)` arrondis par le plus fort reste ; ce qui manque est complété sans contrainte de genre ;
  - historique plus long : top titres et top artistes sur 12 mois, 100 titres aimés ;
  - réglages **par profil** : `genreDiversity` (0,5 par défaut) et `excludedGenres` (comparés aux 3 premiers tags de genre de l'artiste) ; le genre est enregistré sur chaque titre (`tracks.genre`) et affiché ;
  - logs : répartition des genres écoutés, des graines et des titres choisis.
  **Non vérifié en production** : qualité des tags Last.fm sur les petits artistes (genre « inconnu »), durée du premier lancement (environ 150 appels `artist.gettoptags` de plus, puis le cache).
- **Suppression des titres introuvables dans Plex** (10/11/2026, réglage `deleteNotFoundInPlex`, désactivé par défaut) : certains titres (par exemple « Logistics - Toy Town ») restaient en attente à chaque ménage et prévenaient sur Discord chaque semaine. Une fois le réglage activé, un titre introuvable deux ménages d'affilée, et non marqué « Garder », passe par la suppression normale (vérification realpath, fichier partagé, garde-fou pickarr). Attendre le deuxième ménage évite de perdre un titre aimé à cause d'une erreur passagère de Plex. C'est une exception à « dans le doute on garde », faite à la demande de Julien. Pourquoi Plex ne trouve pas ces fichiers n'a pas été étudié.
- **Deezer abandonné** (15/10/2026) : Akamai bloque toute l'IP publique de Julien (`api.deezer.com` et `www.deezer.com` en 403, depuis le Mac comme depuis le serveur), pas une limite de débit (qui répondrait `Quota limit exceeded`). Pochettes : vignette YouTube Music agrandie (`=w300-h300`). Extraits : API iTunes, recherche stricte (environ 2 titres sur 3 trouvés sur un échantillon drum & bass / phonk), 3 s entre appels, pause d'une heure après un 403/429. Contrôle « Extraits (iTunes) » sur la page État. **Vérifié en production le 15/10** : pochettes et extraits affichés. pickarr utilise aussi Deezer pour ses tags : il continue sans (403 → null), mais les tags peuvent être moins complets ; à signaler à dhmetha.
- **Workspace pnpm** (pnpm 10.30.3, figé par `packageManager`) : un seul `pnpm-lock.yaml`, commandes à la racine. Les types des réponses de l'API sont dans `api/src/contracts.ts` et le front les importe (`discoverr-api/contracts`) au lieu de les recopier. Versions identiques à npm sauf rollup 4.64.6 → 4.64.7 et `@vue/compiler-*` 3.5.44 tiré par vue-tsc (outillage de build seulement). `fastify` ajouté aux dépendances de l'API : il était importé sans être déclaré.
- Tests d'intégration (`pnpm test`, lancés par la CI) : cycle complet, validation, reprise, ménage (❤️ / Garder / autre playlist, suppression, fichier partagé entre profils, Plex injoignable, titre introuvable), garde-fou de la bibliothèque pickarr partagée.
- Bug corrigé grâce aux tests : avec deux profils sur le même compte Plex, la playlist discoverr de l'un comptait comme « autre playlist » pour l'autre, et un titre proposé aux deux était toujours gardé. Les playlists des profils du même compte sont maintenant ignorées.
- Sauvegarde de la base avant chaque lancement : `DATA_DIR/backups`, 10 copies gardées (`VACUUM INTO`). Un échec prévient sur Discord sans bloquer le lancement.

### Petites dettes connues
- Le compose de media-server déclare encore `version: "3.8"` (obsolète, ignoré par Docker).
- Le choix entre « titres similaires » et « nouveaux artistes » se fait par quota simple (puis par genre à l'intérieur de chaque groupe). L'ordre final est mélangé par Fisher-Yates (`shuffle` dans `common/text.ts`).
