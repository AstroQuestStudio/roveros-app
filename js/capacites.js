// capacites.js — ce que le navigateur de l'appareil sait faire, et ce que l'on peut donc lui proposer.
//
// Sur iPhone et iPad, tous les navigateurs reposent sur WebKit : pas de Web Bluetooth. L'appareil ne peut donc pas
// tenir la liaison avec le rover (rôle « téléphone relais »), mais il peut très bien PILOTER à travers un téléphone relais
// (rôle « poste de contrôle » : MQTT sur WebSocket, vidéo, voix). Ce module le dit à l'utilisateur au lieu de le renvoyer
// vers Chrome sur Android.
//
// Module PUR : rien ne touche à window, navigator ni document à l'import ; l'environnement est passé en paramètre
// (`env`), ce qui le rend testable avec Node.

/**
 * Famille de l'appareil : 'ios' (iPhone, iPad, iPod, tous navigateurs), 'android', 'bureau' ou 'inconnu'.
 * Un iPad récent se présente comme un Mac : on le reconnaît à son écran tactile.
 */
export function famillePlateforme(env = globalThis) {
  const nav = env.navigator ?? {};
  const ua = String(nav.userAgent ?? '');
  if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
  if (/Macintosh/.test(ua) && Number(nav.maxTouchPoints) > 1) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Windows|Macintosh|Linux|CrOS/.test(ua)) return 'bureau';
  return 'inconnu';
}

const existe = (env, nom) => typeof env[nom] !== 'undefined';

/**
 * Relevé des capacités utiles à l'application.
 * `video` : 'h264' (le navigateur a un décodeur WebCodecs ; la prise en charge d'un profil précis n'est pas testée ici)
 *           ou 'sans-h264' (il ne sait décoder que les images JPEG) ;
 * `voix`  : 'opus' (WebCodecs audio des deux côtés) ou 'pcm' (non compressé, repli).
 */
export function capacites(env = globalThis) {
  const nav = env.navigator ?? {};
  const famille = famillePlateforme(env);
  const bluetooth = !!nav.bluetooth && typeof nav.bluetooth.requestDevice === 'function';
  const contexteSur = env.isSecureContext !== false;
  const micro = contexteSur && !!nav.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function';
  const audio = existe(env, 'AudioContext') || existe(env, 'webkitAudioContext');
  const video = existe(env, 'VideoDecoder') && existe(env, 'EncodedVideoChunk') ? 'h264' : 'sans-h264';
  const voix = existe(env, 'AudioEncoder') && existe(env, 'AudioDecoder') && existe(env, 'AudioData') ? 'opus' : 'pcm';
  return {
    famille,
    bluetooth,
    websocket: existe(env, 'WebSocket'),
    contexteSur,
    micro,
    audio,
    video,
    voix,
    verrouEcran: !!nav.wakeLock,
    pleinEcran: !!env.document?.documentElement?.requestFullscreen,
    vibration: typeof nav.vibrate === 'function',
    manette: typeof nav.getGamepads === 'function',
    // Ce que l'appareil peut faire pour le rover.
    piloter: existe(env, 'WebSocket'), // poste de contrôle : il suffit de WebSocket (le reste a des plans B)
    relayer: bluetooth && contexteSur, // téléphone relais : exige le Bluetooth web
  };
}

/**
 * Texte du bandeau de la fenêtre de connexion quand le Bluetooth web manque, et option à mettre en avant.
 * Renvoie null quand le Bluetooth est disponible (rien à dire).
 *  - texte : phrase affichée ;
 *  - recommande : identifiant de l'option à mettre en avant ('poste') ou null.
 */
export function messageSansBluetooth(cap) {
  if (cap.bluetooth) return null;
  if (cap.famille === 'ios') {
    return {
      texte: "Sur iPhone et iPad, le navigateur n'a pas le Bluetooth : cet appareil ne peut pas se connecter directement au rover. "
        + 'Il peut le piloter avec « Poste de contrôle », à travers un téléphone Android posé sur le rover (relais). '
        + 'La démo marche aussi.',
      recommande: 'poste',
    };
  }
  return {
    texte: "Ce navigateur n'a pas le Bluetooth web (Firefox, Safari…). Ouvrez la page dans Chrome sur Android ou sur ordinateur pour "
      + "tenir la liaison avec le rover, ou pilotez-le avec « Poste de contrôle » à travers un téléphone relais. La démo marche aussi.",
    recommande: 'poste',
  };
}

/**
 * Limites du poste de contrôle sur cet appareil, une phrase par limite (liste vide : rien à signaler).
 * Sert à prévenir l'utilisateur au lieu de le laisser devant un bouton sans effet.
 */
export function limitesPoste(cap) {
  const l = [];
  if (!cap.contexteSur) l.push("Page ouverte sans https : le micro est indisponible. Ouvrez l'adresse https de l'application.");
  else if (!cap.micro) l.push("Ce navigateur ne donne pas accès au micro : le bouton « Parler » ne fonctionnera pas.");
  if (!cap.audio) l.push("Pas d'audio dans ce navigateur : on ne pourra ni écouter le rover ni jouer les sons.");
  if (cap.video === 'sans-h264') l.push("Ce navigateur ne décode pas le H.264 : la vidéo du téléphone relais risque de rester vide (le téléphone choisit lui-même son format).");
  if (cap.voix === 'pcm') l.push('Voix non compressée (PCM) : ce navigateur ne connaît pas Opus. Plus de débit, mais ça fonctionne.');
  if (cap.famille === 'ios') {
    l.push("Sur iPhone, ajoutez l'application à l'écran d'accueil (Partager, puis « Sur l'écran d'accueil ») pour le plein écran ; "
      + 'gardez-la au premier plan, car iOS suspend les pages en arrière-plan.');
  }
  return l;
}
