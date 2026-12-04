# RoverOS : télécommande web

Application web pour piloter un rover à roues Mecanum depuis un téléphone (ou un ordinateur) :
manettes tactiles, carte en direct du sonar, comportements autonomes, tableau de bord, réglages.
C'est un site **statique** : aucun outil de compilation, aucune dépendance chargée depuis internet
(la police Geist est dans le dossier, sous licence OFL).

## L'ouvrir

- En ligne : ouvrez l'adresse de la page dans **Chrome sur Android**. Le bouton « Partage » affiche un QR code pour la passer à quelqu'un d'autre.
- Installable : menu de Chrome, « Installer l'application » (ou le bouton de l'écran Partage). Une fois ouverte, elle fonctionne **sans connexion internet**.
- Sans rover : choisissez **Démo**. Un faux rover vit dans la page (pièce avec murs et obstacles, sonar, carte qui se remplit, tous les comportements) et parle le même protocole que le vrai.
- Raccourcis d'adresse : `?demo` lance la démo ; `?sim=ws://hôte:8765/ws` se connecte au simulateur sur PC.

## Se connecter

| Mode | Usage |
|---|---|
| Bluetooth | le vrai rover (service UART Nordic, ou `Rover-XXXX`). Reconnexion automatique. |
| WebSocket | le simulateur sur PC (`ws://hôte:8765/ws`) |
| Démo | rien à brancher (choix du firmware Rust ou MicroPython) |

À la connexion, l'application détecte la famille du firmware (`rust`, `micropython`, `demo`, `inconnu`) depuis `info` et `modes`, et adapte l'écran aux capacités disponibles (modes autonomes, sauvegarde en flash et réglages d'usine, changement de nom, diagnostic matériel étendu, essai de liaison sur 50 trames par écho `0x12` ou `PING`).

Le protocole (trames binaires, commandes texte) est décrit dans `PROTOCOLE.md` du projet RoverOS ; `js/protocole.js` le code et le décode.
L'application n'envoie jamais plus de 25 trames par seconde.

## Compatibilité

| Navigateur | Bluetooth | Démo / WebSocket |
|---|---|---|
| Chrome sur Android | oui | oui |
| Chrome ou Edge sur ordinateur | oui | oui |
| Safari et Chrome sur iPhone, Firefox | non (pas de Web Bluetooth) | oui |

Le WebSocket depuis une page en `https` n'accepte que `ws://localhost` ou `wss://` : pour parler à un simulateur du réseau local, ouvrez la page en `http` en local (voir plus bas).

## Piloter

- **Deux zones tactiles** : posez le pouce n'importe où, la manette apparaît dessous. Gauche : déplacement. Droite : rotation. Un bouton **Stop** (freinage normal) et la vitesse maximale (25, 50, 75, 100 %) restent sous le pouce.
- **Arrêt d'urgence** : toujours visible. Un toucher suffit à tout arrêter ; il reste verrouillé jusqu'à ce qu'on **maintienne** le bouton 1 seconde.
- **Incliner** : pilotage en penchant le téléphone (tant qu'un doigt reste posé). Calibration du neutre et zone morte dans les réglages.
- **Carte** : pincer pour zoomer, glisser pour déplacer, toucher un point pour y envoyer le rover.
- **Manette de jeu (PC)** : toute manette reconnue par le navigateur (Xbox, PlayStation, 8BitDo…). Stick gauche = avancer / reculer / côté, stick droit (gauche-droite) = rotation : les trois se superposent (avancer en tournant, glisser en diagonale). Gâchette droite = boost progressif, gauche = précision. A = stop, LB / RB = cran de vitesse − / +, Y = bouclier (sécurités), X = vidéo. Manette débranchée en marche = stop immédiat.
- **Clavier (PC)** : flèches ou ZQSD pour avancer (deux touches = diagonale Mecanum), A et E pour tourner. **Pavé numérique** : 8/2 avant/arrière, 4/6 gauche/droite, 7/9 tourner (verrouillage numérique allumé ou non), 5 ou Espace pour Stop, Échap pour l'arrêt d'urgence. Le rover s'arrête aussi si la fenêtre perd le focus ou passe en arrière-plan.
- Réglages de confort : mode gaucher, vibrations, écran qui reste allumé, disposition télécommande ou carte, plein écran.

## Démo JPO

Onglet **Modes** → **Lancer la démo JPO** : le rover enchaîne tout seul une présentation (bonjour, exploration de la salle, retour à la base, « je te suis », remerciements). Un bandeau grand format affiche l'étape, la barre de progression et le temps restant, avec Pause, Étape suivante et Arrêter. Entre deux étapes, le rover reçoit toujours « mode arret » et marque une pause de 1,5 s. La démo s'arrête seule si la liaison tombe, si la tension passe sous 5,6 V pendant plus de 2 s, ou sur arrêt d'urgence. Une étape dont le mode n'est pas annoncé par le rover est sautée. Le mode public masque la navigation et les réglages pendant la démo. Les étapes sont dans `js/demo-jpo.js` (`ETAPES_DEFAUT`).

## Lancer en local

```sh
python -m http.server 8000      # ou tout autre serveur de fichiers
# puis ouvrir http://localhost:8000/
```

Le service worker et le Bluetooth demandent `https` ou `localhost`.

## Tests

```sh
node --test tests/              # protocole, file d'envoi (25 trames/s), faux rover, QR code
node outils/generer-icones.mjs  # régénère les icônes SVG et PNG
```

## Organisation

```
index.html            la page
css/style.css         tout le style (css/polices : Geist)
js/protocole.js       codage et décodage des trames (pur, testé)
js/transport*.js      Bluetooth, WebSocket, Démo : même interface (envoyer, événements trame et etat)
js/faux-rover.js      le rover simulé de la démo
js/carte.js           la carte en direct (canvas)
js/manettes.js        manettes flottantes, clavier, envoi à 20 Hz
js/inclinaison.js     pilotage à l'inclinaison
js/bord.js            tableau de bord et radar
js/reglages.js        paramètres du rover et console
js/qr.js              générateur de QR code
js/app.js             le chef d'orchestre
js/firmware.js        détection du firmware et capacités
sw.js, manifest.webmanifest, icones/   installation et hors ligne
```

Pour publier une nouvelle version, changez `VERSION` dans `sw.js` : les téléphones renouvellent leur cache à la visite suivante.

## Crédits

Police [Geist](https://github.com/vercel/geist-font), licence SIL OFL 1.1 (`css/polices/OFL-Geist.txt`).
La direction visuelle suit les principes de [unslop](https://github.com/heydamir/unslop) (Damir Sokolovsky, CC BY 4.0) : une rampe de gris unique, un seul accent, pas de dégradé ni de lueur, grille de 4 px, une seule courbe d'animation.

## Poste de contrôle (PC) + téléphone relais

Le téléphone reste posé sur le rover (Bluetooth) et prolonge la liaison par Internet vers un PC : **PC → Internet → téléphone → Bluetooth → rover**. Ça marche sur un Wi-Fi d'école ou d'entreprise qui isole les appareils : les deux se connectent seulement EN SORTIE à un relais MQTT public (HiveMQ, EMQX ou Mosquitto).

1. Téléphone, connecté au rover : touchez le nom du rover en haut → *Relayer vers un PC…* (code **0001** par défaut). Gardez l'écran allumé.
2. PC : nom du rover → *Poste de contrôle (PC)…* (même code). La connexion est automatique ; clavier, carte et journal fonctionnent comme en direct.

**Fiabilité** : chaque appareil se connecte aux trois relais EN MÊME TEMPS et envoie chaque trame par tous ; la première copie arrivée est gardée (numéro de séquence, doublons jetés). Le relais le plus rapide gagne et la liaison tient tant qu'un seul relais répond. **Vitesse** : le cran *Turbo* (1,2 m/s) met aussi les moteurs à pleine puissance (pwm_max 3600) et remet la puissance d'avant en le quittant. **Caméra** : bouton 📷 pour passer à la caméra suivante du téléphone (grand-angle, téléobjectif…).

**Réseau qui change** (point d'accès Wi-Fi, sortie de zone, passage en 4G/5G) : chaque connexion au relais envoie un battement toutes les 4 s et se déclare perdue après 10 s de silence ; le PC attend des nouvelles du téléphone (5 s max) et le téléphone du PC (8 s max), sinon tout est reconnecté ; le retour du réseau (`online`) ou de l'application au premier plan relance les connexions sur-le-champ. Activez les **données mobiles** du téléphone pour continuer au-delà de la zone Wi-Fi.

**Qualité vidéo** : H.264 profil High (puis Main, Baseline si besoin), 720p ou 1080p (bouton HD/720), 30 ou 60 images/s (bouton 60/30), débit de 1,5 à 16 Mbit/s adapté en continu ; boutons ↔ (portrait / paysage : tourne de 90°), ⟳, ⇋ miroir, ⛶ plein cadre (remplit l'écran) ou image entière.

**Réglages de la caméra** (boutons de la barre vidéo ; seuls ceux que le téléphone annonce s'affichent) : zoom (− et +, molette sur la vidéo, raccourcis 0,5× 1× 2× 4× selon les bornes de la caméra), lampe torche 🔦, mise au point AF ou verrouillée, exposition ± par demi-pas, profil « Fluide » (720p, 60 i/s) ou « Net » (1080p, 30 i/s). Le téléphone borne chaque valeur à ce que sa caméra sait faire ; un réglage refusé est journalisé sans arrêter la vidéo.

**Portée « infinie »** : la liaison passe par Internet, donc elle dure tant que le téléphone a du réseau, Wi-Fi OU 4G/5G (activez les données mobiles et, sur Samsung, Réglages → Connexions → Wi-Fi → « Commutateur réseau intelligent »). Après une coupure ou un changement de réseau : reconnexion aux 3 relais avec des délais croissants (0,6 s → 30 s, avec du hasard : évite de se faire bannir des relais publics), réveil immédiat au retour du réseau, et reconstruction COMPLÈTE de la session après 45 s sans relais. Chaque session a un identifiant : quand un côté se reconstruit ou recharge la page, l'autre ne jette plus ses messages comme doublons (avant : 10 à 20 s de silence, mesuré 22 s, maintenant 0,2 s). Le canal est en version 2 : les anciennes pages (v40 et avant) ne se parlent plus avec les nouvelles, rechargez les deux.

Simple avant tout : pas d'appairage, pas de mot de passe (le code sert à se retrouver, pas à se protéger ; n'importe qui connaissant le principe et le code peut se joindre). Le PC ne peut ni mettre à jour le firmware ni redémarrer le rover (commandes bloquées par le téléphone) ; si le PC se tait pendant une marche (500 ms) ou si la liaison au relais tombe, le téléphone arrête le rover, puis se reconnecte tout seul. Latence typique : 50 à 100 ms.

**Retour vidéo** : le téléphone filme avec sa caméra arrière et envoie des images JPEG (320 × 180, jusqu'à 8 par seconde) sur une connexion séparée de celle des commandes ; elles s'affichent en plein écran derrière les commandes, la carte passant en miniature en haut à droite. Boutons à gauche : ⟳ tourne l'image de 90° (téléphone posé de travers), ⇋ miroir, × ferme la vidéo (carte plein écran) ; menu du rover → *Vidéo du téléphone* pour la rouvrir ; réglages mémorisés. La caméra ne tourne que tant que le PC regarde. Le téléphone demande la permission de la caméra au lancement du relais : acceptez-la. Essai sans caméra : `?camerafictive=1`.

Les modules `relais-signal.js`, `relais-rtc.js`, `relais-liaison.js` et `relais-code.js` (appairage WebRTC direct, utile sur un Wi-Fi qui laisse les appareils se parler) sont conservés mais ne sont plus utilisés par l'interface.

- **Instruments sur la vidéo (HUD)** : en bas de l'image, distance de l'obstacle devant (jauge vert / orange / rouge), vitesse, tension (ambre sous 6,2 V, rouge sous 5,6 V), cap, délai réseau (orange au-delà de 120 ms, rouge au-delà de 250 ms) et qualité vidéo ; ils ne captent aucun clic, le bouton HUD de la barre vidéo les masque (mémorisé).
- **Qualité automatique** : si la liaison sature (Wi-Fi faible, 4G), la vidéo descend d'un cran toute seule (1080p, 720p60, 720p30, 540p, 360p, 240p à 15 i/s) pour laisser passer les ordres de pilotage ; elle remonte après 20 s de bonne liaison, jamais au-dessus du profil choisi (Fluide, Net ou Éco).

## Suivi caméra

Le téléphone posé sur le rover suit la personne devant sa caméra, à environ 1 m. Il envoie au pilote une commande comme une manette (source « suivi »). Désactivé à chaque démarrage.

- **Activer** : bouton « Suivi caméra » dans la feuille « Relayer vers un PC » du téléphone, ou « Suivre » dans la barre vidéo du PC (trame `0xF4`, relayée par le téléphone, jamais transmise au rover).
- **Détection** : COCO-SSD (TensorFlow.js 4.22.0 et coco-ssd 2.2.3, chargés depuis jsDelivr seulement à l'activation). Les poids du modèle sont téléchargés par coco-ssd depuis son emplacement par défaut. Hors ligne, le suivi reste désactivé avec un message.
- **Sécurités** : vitesse plafonnée à 0,6 m/s et au cran choisi ; personne perdue depuis 1 s : commande nulle ; liaison coupée, arrêt d'urgence, obstacle, reprise par une manette du PC : arrêt immédiat.
- **Limites** : le champ de la caméra (≈ 70° × 55°) ne montre souvent qu'une partie du corps à 1 m, d'où une distance « au plus » sans avance. Le zoom n'est pas pris en compte. Le modèle tourne sur le fil principal : à valider sur le vrai téléphone.

## Voix et sons du rover

Deux sens de voix, en direct, sans enregistrement, et une banque de sons déclenchée depuis le PC.

- **Tout actif par défaut** : la voie audio s’ouvre dès que le téléphone relais est connecté. Plus d’interrupteur à régler sur le téléphone : son haut-parleur joue la voix et les sons, son micro ne s’ouvre que sur l’ordre « Écouter ».
- **Boutons de la colonne vidéo** : 🎤 Parler (vert = prêt, rouge = en train de parler, grisé = impossible, la raison s’affiche au survol et en toast ; maintenir, ou un clic pour commencer et un clic pour arrêter selon le réglage du panneau 🔊) · 👂 Écouter le rover · 🔊 panneau des sons (tir, recul, banque) · 🌙 écran du téléphone noir ou allumé. Touche M pour parler.
- **Raccourcis** : touches 1 à 9 pour les sons, panneau ouvert ou fermé, hors des champs de saisie.
- **Échap** : panneau ouvert sans son, il se ferme ; avec un son, il arrête le son. Échap déclenche aussi l’arrêt d’urgence, comme partout ailleurs.
- **Double flux** : la voix descend d’un palier quand la vidéo ou les commandes souffrent ; la ligne « Double flux » du relevé vocal (sous les boutons) dit ce qui passe.

- **PC vers téléphone** : maintenez « Parler » (ou la touche **M**) ; votre micro n'est ouvert que pendant l'appui. Le haut-parleur du téléphone joue votre voix. La barre Espace reste l'arrêt franc du rover.
- **Téléphone vers PC** : « Écouter » (👂) sur le PC. Le micro du téléphone ne s'ouvre que sur cet ordre, et n'envoie que pendant l'écoute. Le bandeau « Micro actif » s'affiche tant qu'il envoie.
- **Banque de sons** : panneau 🔊 du PC, un bouton par son, favoris (☆) gardés dans le navigateur. Le PC n'envoie que l'identifiant du son ; le téléphone le joue depuis son cache (`sons/index.json`, fichiers listés dans `sw.js`). Aucun son ne traverse le relais.
- **Coupures** : liaison perdue, arrêt d'urgence, PC silencieux, onglet sans focus, écran du téléphone caché : tout s'arrête. Si le navigateur du téléphone suspend le son, la bannière « Touchez l’écran pour activer le son » s’affiche : un toucher suffit.
- **Confidentialité** : les voies passent par les mêmes relais publics que le pilotage, sur un sujet dérivé du code. **Avant d'écouter des visiteurs, prévenez-les qu'ils sont entendus.** Le code `0001` est public : changez-le avant tout micro ouvert.
- **Codec** : Opus 48 kHz à 48 kbit/s (WebCodecs) si les deux appareils le savent ; sinon PCM 16 bits 16 kHz, non compressé (≈ 256 kbit/s). Le µ-law 8 bits ne sert plus qu'aux anciens téléphones. Paquets de 60 ms (100 ms sur un relais au débit serré), relais VPS3 en premier, jamais EMQX. Tampon anti-gigue adaptatif (80 ms, jusqu'à 200 ms), dissimulation des pertes, fondus de 5 ms. Le PC affiche dans le panneau Voix ce qu'il émet, ce que le téléphone reçoit et ce que le PC reçoit.
- **Limites** : rien n'est vérifié sur un vrai téléphone ni dans un vrai navigateur (micro, Opus, latence, écran éteint). Le larsen est évité par semi-duplex (le micro local se tait pendant la voix reçue) et par un limiteur, pas par une annulation d'écho complète.

**Tir** : le gros bouton « TIR » du panneau Sons joue le son du tir sur le téléphone. Si la case « Recul du tir » est cochée (décochée par défaut, mémorisée dans le navigateur), le rover fait une secousse : 200 ms en arrière à 0,25 m/s, puis 200 ms en avant, jamais plus de 0,3 m/s et au plus un tir toutes les 1,5 s. Le recul est refusé sous arrêt d'urgence, sans liaison, sans information récente du rover, si un drapeau d'obstacle ou de choc est levé, ou si le sonar voit un obstacle à moins de 50 cm. Toute commande manuelle l'annule aussitôt. Limite : le rover n'a pas de capteur arrière dédié ; le sonar ne couvre que la direction où pointe sa tête.

**Écran noir** (téléphone posé sur le rover, en relais) : un voile noir plein écran couvre l'écran. Une page web ne peut pas éteindre l'écran : le verrou d'écran reste actif et tout tourne dessous (relais, caméra, audio, Bluetooth). Déclenchement : bouton « Écran noir » du téléphone, automatiquement après 30 s sans geste (case « Écran noir automatique », cochée par défaut, active seulement en relais avec le rover connecté), ou par le PC (« Écran du téléphone : noir / allumé »). Jamais pendant un arrêt d'urgence, un réglage caméra en cours, ou en mode manette locale. Réveil volontaire : appui long de 1,5 s ou trois appuis rapides ; un appui simple ne fait rien. Réveil automatique : urgence, perte du rover ou du PC depuis plus de 5 s, tension basse, panne du pilote moteurs, nouveau message du PC. Le bandeau « Micro actif » reste visible au-dessus du voile quand le micro envoie. **Limites** : l'écran n'est pas éteint, seulement masqué (sur OLED, le noir consomme peu). Le comportement réel du verrou d'écran, des gestes et du Bluetooth en arrière-plan n'est pas vérifié sur un téléphone. Le PC ne reçoit pas de confirmation de l'ordre qu'il envoie.
