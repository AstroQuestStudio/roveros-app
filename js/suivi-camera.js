// suivi-camera.js — le téléphone (posé sur le rover) suit la personne avec sa caméra. Il envoie au Pilote une commande
// comme une manette, pour la source « suivi ». Quatre étages :
//   1. fonctions pures (testables sans caméra ni réseau) : angle et distance d'après l'image, choix de la personne,
//      commande (zones mortes, plafonds, recul lent, lissage) ;
//   2. SuiviPersonne : l'état (arrêté, cherche, suit, perdue) et les délais de sécurité (1,0 s = commande nulle,
//      1,5 s = plus rien n'est envoyé) ;
//   3. DetecteurPersonne : COCO-SSD (TensorFlow.js) chargé seulement quand le suivi est activé, image réduite, une analyse
//      à la fois, saute les images si l'analyse est lente ;
//   4. ControleSuivi : relie le tout au Pilote, aux arrêts de sécurité (liaison, urgence, obstacle) et à la caméra.
// Aucun calcul lourd n'est fait dans le chemin des trames de manette : le suivi ne fait que remplir une source.

const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
const borner = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- réglages ----------
export const CHAMP_HORIZONTAL = 70; // ° : caméra principale, image en paysage
export const CHAMP_VERTICAL = 55; // °
export const TAILLE_PERSONNE = 1.7; // m
export const DISTANCE_CIBLE = 1.0; // m
export const VMAX_SUIVI = 0.6; // m/s : plafond du suivi (et jamais plus que le cran choisi)
export const ZONE_MORTE_ANGLE = 4; // °
export const ANGLE_PLEIN = 30; // ° : rotation maximale au-delà de cet écart
export const ZONE_MORTE_DISTANCE = 0.10; // m
export const RECUL_MAX = 0.4; // recul : jamais plus de 40 % de vMax
export const TAU_LISSAGE = 0.3; // s : constante du filtre passe-bas de la commande
export const PERTE_COMMANDE_NULLE_MS = 1000; // personne perdue depuis plus de 1,0 s -> commande nulle
export const PERTE_SILENCE_MS = 1500; // au-delà : plus rien n'est envoyé
export const SEUIL_CONTINUITE = 0.3; // fraction de la largeur d'image : saut toléré d'une image à l'autre
export const DISTANCE_MIN = 0.3; // m
export const DISTANCE_MAX = 5; // m
const SEUIL_BORD = 0.01; // fraction de la hauteur : la boîte touche le bas de l'image à moins de 1 %

/**
 * Angle horizontal de la personne (°), positif = à droite. Modèle sténopé : la focale vaut (L/2)/tan(champ/2).
 * Vérifié : x = 3L/4 avec champ 70° -> atan(0,5·tan 35°) ≈ 19,3°.
 */
export function angleDepuisImage(xCentre, largeurImage, champDegres = CHAMP_HORIZONTAL) {
  if (!(largeurImage > 0)) return 0;
  const demi = largeurImage / 2;
  return deg(Math.atan(((xCentre - demi) / demi) * Math.tan(rad(champDegres / 2))));
}

/**
 * Distance (m) d'après la hauteur de la silhouette : d = taille·H / (2·tan(champ/2)·h).
 * Renvoie { distance, coupee }. Si la boîte touche le bas de l'image, la personne est sans doute coupée : la distance
 * est alors « au plus » (la vraie hauteur est plus grande, donc la personne est plus proche), coupee = true.
 * distance = null si la boîte est invalide (la commande doit alors ne rien faire).
 * Vérifié : H = 240, h = 120, champ 55° -> 1,7·240 / (2·0,5206·120) ≈ 3,27 m.
 */
export function distanceDepuisBoite(hauteurBoite, hauteurImage, champVerticalDegres = CHAMP_VERTICAL, tailleReelle = TAILLE_PERSONNE, { toucheBasDeImage = false } = {}) {
  const h = Number(hauteurBoite);
  const H = Number(hauteurImage);
  if (!(h > 0) || !(H > 0)) return { distance: null, coupee: !!toucheBasDeImage };
  const distance = (tailleReelle * H) / (2 * Math.tan(rad(champVerticalDegres / 2)) * h);
  return { distance, coupee: !!toucheBasDeImage };
}

const centreBoite = (d) => ({ x: d.bbox[0] + d.bbox[2] / 2, y: d.bbox[1] + d.bbox[3] / 2 });
const boiteValide = (d) => d && d.class === 'person' && Array.isArray(d.bbox) && d.bbox.length === 4 && d.bbox[2] > 0 && d.bbox[3] > 0;

/**
 * Choisit la personne suivie parmi les détections (seules les « person » comptent).
 * Si on suivait quelqu'un (cibleAvant = { x, y }, centre en pixels), on garde la détection la plus proche de ce centre,
 * tant qu'elle reste à moins de `seuilContinuite` pixels : on ne saute pas sur un autre passant.
 * Sinon : la plus grande, et la plus centrée à surface égale (si largeurImage est connue).
 */
export function choisirCible(detections, cibleAvant = null, seuilContinuite = Infinity, largeurImage = 0) {
  const personnes = (detections ?? []).filter(boiteValide);
  if (personnes.length === 0) return null;
  if (cibleAvant) {
    let meilleure = null;
    let dmin = Infinity;
    for (const d of personnes) {
      const c = centreBoite(d);
      const dist = Math.hypot(c.x - cibleAvant.x, c.y - cibleAvant.y);
      if (dist < dmin) { dmin = dist; meilleure = d; }
    }
    if (meilleure && dmin <= seuilContinuite) return meilleure;
  }
  const score = (d) => {
    const aire = d.bbox[2] * d.bbox[3];
    if (!(largeurImage > 0)) return aire;
    const hors = Math.abs(centreBoite(d).x - largeurImage / 2) / (largeurImage / 2); // 0 au centre, 1 au bord
    return aire * (1 - 0.5 * hors);
  };
  return personnes.reduce((a, b) => (score(b) > score(a) ? b : a));
}

/**
 * Commande du suivi, au format d'une manette : { x, y, w } dans [−1, 1] (x = latéral, toujours 0 ici ; y = avant ;
 * w = rotation, positive = à droite).
 *  - rotation : zone morte de 4°, pleine rotation à 30° ;
 *  - avance/recul : zone morte de 0,10 m ; recul plafonné à 40 % de vMax ; pas d'avance si la distance est « au plus » ;
 *  - vMax (m/s) est le plafond du suivi ; vCran (m/s) est la vitesse du cran choisi : la commande est exprimée par rapport
 *    au cran, donc elle ne le dépasse jamais. Si vCran < vMax, l'écrêtage est proportionnel (les rapports sont gardés) ;
 *  - lissage passe-bas (constante TAU_LISSAGE) avec l'état `precedent` passé en paramètre ; la zone morte est appliquée
 *    AVANT le filtre, donc une cible nulle finit exactement à 0.
 */
export function commandeSuivi({
  angle = 0,
  distance = null,
  distanceCible = DISTANCE_CIBLE,
  vMax = VMAX_SUIVI,
  vCran = vMax,
  coupee = false,
  precedent = null,
  dt = 0.1,
} = {}) {
  // Rotation vers la personne.
  const ecartA = Math.abs(angle);
  const w = ecartA <= ZONE_MORTE_ANGLE ? 0 : Math.sign(angle) * borner((ecartA - ZONE_MORTE_ANGLE) / (ANGLE_PLEIN - ZONE_MORTE_ANGLE), 0, 1);

  // Avance ou recul, en fraction de vMax.
  let y = 0;
  if (Number.isFinite(distance)) {
    const e = distance - distanceCible;
    const eff = Math.abs(e) <= ZONE_MORTE_DISTANCE ? 0 : Math.sign(e) * (Math.abs(e) - ZONE_MORTE_DISTANCE);
    if (coupee) y = eff < 0 ? borner(eff, -RECUL_MAX, 0) : 0; // distance « au plus » : on ne fait qu'un recul sûr
    else y = eff >= 0 ? borner(eff, 0, 1) : borner(eff, -RECUL_MAX, 0);
  }

  // Passage en manette (1 = pleine vitesse du cran), avec écrêtage proportionnel.
  const facteur = vMax / Math.max(vCran, 1e-3);
  let cy = y * facteur;
  let cw = w * facteur;
  const m = Math.max(1, Math.abs(cy), Math.abs(cw));
  cy /= m;
  cw /= m;

  // Lissage passe-bas. Une combinaison convexe de valeurs bornées reste bornée.
  const p = precedent ?? { x: 0, y: 0, w: 0 };
  const k = 1 - Math.exp(-Math.max(0, dt) / TAU_LISSAGE);
  const lisse = (cible, avant) => {
    const v = avant + (cible - avant) * k;
    return cible === 0 && Math.abs(v) < 0.02 ? 0 : v;
  };
  const sortie = { x: 0, y: lisse(cy, p.y), w: lisse(cw, p.w) };
  return { x: 0, y: sortie.y === 0 ? 0 : sortie.y, w: sortie.w === 0 ? 0 : sortie.w };
}

const NUL = Object.freeze({ x: 0, y: 0, w: 0 });

/**
 * État du suivi. observer() reçoit une détection fraîche (image neuve) et renvoie la commande ; mettreAJour(t) est appelée
 * régulièrement (environ toutes les 100 ms) et renvoie la commande nulle une fois quand la personne est perdue depuis
 * plus de 1,0 s, puis plus rien (null) après 1,5 s : le Pilote répète la dernière valeur, donc la dernière envoyée doit être nulle.
 */
export class SuiviPersonne {
  constructor({ distanceCible = DISTANCE_CIBLE, vMax = VMAX_SUIVI, vCran = vMax, champH = CHAMP_HORIZONTAL, champV = CHAMP_VERTICAL } = {}) {
    this.distanceCible = distanceCible;
    this.vMax = vMax;
    this.vCran = vCran;
    this.champH = champH;
    this.champV = champV;
    this.etat = 'arrete'; // arrete | cherche | suit | perdue
    this.cible = null; // centre (px) de la personne suivie
    this.derniere = null; // instant de la dernière détection fraîche
    this.sortie = { ...NUL };
    this._tPrec = null;
  }

  demarrer(t) {
    this.etat = 'cherche';
    this.cible = null;
    this.derniere = t;
    this._tPrec = t;
    this.sortie = { ...NUL };
  }

  arreter() {
    this.etat = 'arrete';
    this.cible = null;
    this.derniere = null;
    this.sortie = { ...NUL };
  }

  fixerDistance(m) {
    if (Number.isFinite(m)) this.distanceCible = borner(m, DISTANCE_MIN, DISTANCE_MAX);
  }

  /** Détection d'une image neuve. Renvoie la commande à envoyer, ou null si rien à dire. */
  observer({ detections, largeur, hauteur, t }) {
    if (this.etat === 'arrete' || !(largeur > 0) || !(hauteur > 0)) return null;
    const cible = choisirCible(detections, this.cible, SEUIL_CONTINUITE * largeur, largeur);
    if (!cible) return null; // pas de personne : c'est mettreAJour qui décide de la perte
    const [x, y, w, h] = cible.bbox;
    const centre = { x: x + w / 2, y: y + h / 2 };
    this.cible = centre;
    this.derniere = t;
    const portrait = hauteur > largeur;
    const { distance, coupee } = distanceDepuisBoite(h, hauteur, portrait ? this.champH : this.champV, TAILLE_PERSONNE, {
      toucheBasDeImage: y + h >= hauteur * (1 - SEUIL_BORD),
    });
    if (distance === null) return null;
    const angle = angleDepuisImage(centre.x, largeur, portrait ? this.champV : this.champH);
    const dt = this._tPrec === null ? 0.1 : borner((t - this._tPrec) / 1000, 0, 0.5);
    this._tPrec = t;
    const cmd = commandeSuivi({ angle, distance, distanceCible: this.distanceCible, vMax: this.vMax, vCran: this.vCran, coupee, precedent: this.sortie, dt });
    this.sortie = cmd;
    this.etat = 'suit';
    return cmd;
  }

  /** Appelée régulièrement : gère la perte. Renvoie la commande nulle (une fois) ou null. */
  mettreAJour(t) {
    if (this.etat === 'arrete' || this.derniere === null) return null;
    const age = t - this.derniere;
    if (age < PERTE_COMMANDE_NULLE_MS) return null;
    this.etat = 'perdue';
    // Le Pilote répète la dernière valeur : si elle n'est pas nulle, il faut l'annuler, même tard (sécurité d'abord).
    // Au-delà de PERTE_SILENCE_MS, rien d'autre n'est envoyé.
    if (this.sortie.y === 0 && this.sortie.w === 0) return null;
    this.sortie = { ...NUL };
    return { ...NUL };
  }
}

// ---------- détection (TensorFlow.js + COCO-SSD) : chargée seulement quand le suivi est activé ----------

// Versions exactes et anciennes (plus de deux semaines), chargées depuis jsDelivr. Les poids du modèle, eux, sont téléchargés
// par coco-ssd depuis son emplacement par défaut (storage.googleapis.com) : hors de jsDelivr, à savoir en cas de réseau filtré.
export const URL_TFJS = 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js';
export const URL_COCO_SSD = 'https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js';
export const LARGEUR_ANALYSE = 320; // px : l'image analysée est réduite à cette largeur

function chargerScript(url) {
  return new Promise((ok, ko) => {
    const s = document.createElement('script');
    s.src = url;
    s.async = true;
    s.onload = () => ok();
    s.onerror = () => ko(new Error(`script non chargé : ${url}`));
    document.head.append(s);
  });
}

/** Charge TensorFlow.js puis COCO-SSD (modèle « lite_mobilenet_v2 »). Lève une erreur si le réseau manque. */
export async function chargerCocoSsd() {
  try {
    if (!globalThis.tf) await chargerScript(URL_TFJS);
    if (!globalThis.cocoSsd) await chargerScript(URL_COCO_SSD);
    if (!globalThis.cocoSsd) throw new Error('COCO-SSD indisponible');
    return await globalThis.cocoSsd.load({ base: 'lite_mobilenet_v2' });
  } catch (e) {
    throw new Error(`Chargement du suivi impossible (hors ligne ?) : ${e?.message ?? e}`);
  }
}

/** Copie réduite de la vidéo (LARGEUR_ANALYSE px de large), pour l'analyse. Réutilise un seul canevas. */
let canevasAnalyse = null;
export function imageReduite(video, largeur = LARGEUR_ANALYSE) {
  const h = Math.max(1, Math.round(largeur * ((video.videoHeight || 3) / (video.videoWidth || 4))));
  if (!canevasAnalyse) canevasAnalyse = document.createElement('canvas');
  canevasAnalyse.width = largeur;
  canevasAnalyse.height = h;
  canevasAnalyse.getContext('2d').drawImage(video, 0, 0, largeur, h);
  return canevasAnalyse;
}

/**
 * Analyse la vidéo à ~10 Hz au plus, une analyse à la fois. Une image n'est analysée que si la vidéo a avancé (une image
 * figée ne doit pas passer pour une présence). Si l'analyse est lente, les images intermédiaires sont sautées.
 * Injectables pour les tests : chargerModele, obtenirVideo, obtenirImage.
 */
export class DetecteurPersonne {
  constructor({ chargerModele = chargerCocoSsd, obtenirVideo = () => null, obtenirImage = imageReduite, intervalleMs = 100, horloge = () => performance.now() } = {}) {
    this.chargerModele = chargerModele;
    this.obtenirVideo = obtenirVideo;
    this.obtenirImage = obtenirImage;
    this.intervalleMs = intervalleMs;
    this.horloge = horloge;
    this.modele = null;
    this.surDetections = () => {};
    this._tourne = false;
    this._occupe = false;
    this._minuterie = null;
    this._dernierTemps = -1;
  }

  /** Charge le modèle (une seule fois) puis commence la boucle. Lève une erreur si le chargement échoue. */
  async demarrer() {
    if (!this.modele) this.modele = await this.chargerModele();
    this._tourne = true;
    this._dernierTemps = -1;
    this._boucle();
  }

  arreter() {
    this._tourne = false;
    clearTimeout(this._minuterie);
    this._minuterie = null;
  }

  /** Une passe, puis programme la suivante : jamais deux analyses en même temps. */
  _boucle() {
    if (!this._tourne) return;
    this.analyser().finally(() => {
      if (this._tourne) this._minuterie = setTimeout(() => this._boucle(), this.intervalleMs);
    });
  }

  /** Analyse une image si la vidéo a avancé. Renvoie true si une analyse a été faite. */
  async analyser() {
    if (this._occupe || !this.modele) return false;
    const video = this.obtenirVideo();
    if (!video || video.readyState < 2 || video.currentTime === this._dernierTemps) return false;
    this._dernierTemps = video.currentTime;
    this._occupe = true;
    try {
      const image = this.obtenirImage(video, LARGEUR_ANALYSE);
      const detections = await this.modele.detect(image, 10, 0.4);
      // Un résultat arrivé après l'arrêt est sans effet : le contrôleur vérifie qu'il est actif avant d'agir.
      this.surDetections({ detections, largeur: image.width, hauteur: image.height, t: this.horloge() });
      return true;
    } catch (e) {
      console.warn('Détection du suivi interrompue', e);
      return false;
    } finally {
      this._occupe = false;
    }
  }
}

/** Caméra propre au suivi (quand le téléphone ne filme pas déjà pour le PC). Basse résolution, arrière. */
export async function ouvrirCameraSuivi() {
  const flux = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } } });
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = flux;
  await video.play();
  return { video, fermer() { flux.getTracks().forEach((p) => p.stop()); video.srcObject = null; } };
}

// ---------- contrôleur : relie le suivi au Pilote et aux arrêts de sécurité ----------

/**
 * Le suivi, activé ou non. Deps (toutes injectables) :
 *   pilote        le Pilote (maj(nom, valeur), monde) ;
 *   envoyerStop   () => void : envoie STOP au rover (trame prioritaire) ;
 *   liaisonOk     () => boolean : le rover est-il joint ?
 *   urgence       () => boolean : arrêt d'urgence, ou obstacle / choc signalé par le rover ;
 *   vitesseCran   () => number : vitesse du cran choisi (m/s) ;
 *   detecteur     un DetecteurPersonne (ou un faux) ;
 *   videoEmetteur () => HTMLVideoElement | null : la caméra déjà ouverte pour le PC, si elle existe ;
 *   ouvrirCamera  () => Promise<{video, fermer}> : caméra propre, si pas de caméra existante ;
 *   messages      (texte) => void ;
 *   horloge       () => ms ; minuterie: false pour piloter tick() à la main (tests).
 */
export class ControleSuivi {
  constructor({ pilote, envoyerStop, liaisonOk, urgence, vitesseCran, detecteur, videoEmetteur = () => null, ouvrirCamera = ouvrirCameraSuivi, messages = () => {}, horloge = () => performance.now(), minuterie = true } = {}) {
    this.pilote = pilote;
    this.envoyerStop = envoyerStop;
    this.liaisonOk = liaisonOk;
    this.urgence = urgence;
    this.vitesseCran = vitesseCran;
    this.detecteur = detecteur;
    this.videoEmetteur = videoEmetteur;
    this.ouvrirCamera = ouvrirCamera;
    this.messages = messages;
    this.horloge = horloge;
    this._minuterieActive = minuterie;
    this.suivi = new SuiviPersonne({ vMax: VMAX_SUIVI, vCran: VMAX_SUIVI });
    this.actif = false;
    this._jeton = 0;
    this._camPropre = null;
    this._mondeAvant = false;
    this._minuterie = null;
    this._perduDit = false;
    this._aBouge = false;
    this.detecteur.surDetections = (e) => this._surDetections(e);
    this.detecteur.obtenirVideo = () => this.videoEmetteur() ?? this._camPropre?.video ?? null;
  }

  /** Une commande au Pilote (source « suivi »). */
  _envoyer(cmd) {
    this.pilote.maj('suivi', { x: cmd.x, y: cmd.y, w: cmd.w });
    this._aBouge = cmd.y !== 0 || cmd.w !== 0;
  }

  /** Le cran choisi par l'utilisateur est relu à chaque calcul : il peut changer pendant le suivi. */
  _majCran() {
    const v = Number(this.vitesseCran());
    this.suivi.vCran = Number.isFinite(v) && v > 0 ? v : VMAX_SUIVI;
  }

  /** Active le suivi. Refusé si la liaison manque ou si l'arrêt d'urgence est actif. Renvoie true si démarré. */
  async activer() {
    if (this.actif) return true;
    if (this.urgence()) { this.messages("Arrêt d'urgence ou obstacle : suivi refusé"); return false; }
    if (!this.liaisonOk()) { this.messages('Connectez d’abord le téléphone au rover'); return false; }
    const jeton = ++this._jeton;
    this.messages('Suivi caméra : chargement de la détection…');
    try {
      if (!this.videoEmetteur()) {
        const cam = await this.ouvrirCamera();
        if (jeton !== this._jeton) { cam.fermer(); return false; }
        this._camPropre = cam;
      }
      await this.detecteur.demarrer();
    } catch (e) {
      if (jeton === this._jeton) { this._liberer(); this.messages(e?.message ?? 'Suivi indisponible'); }
      return false;
    }
    if (jeton !== this._jeton) { this._liberer(); return false; }
    // Repère du rover : la commande du suivi est donnée dans le repère du rover, pas dans celui du monde.
    this._mondeAvant = this.pilote.monde === true;
    this.pilote.monde = false;
    this.actif = true;
    this._perduDit = false;
    this.suivi.demarrer(this.horloge());
    if (this._minuterieActive) this._minuterie = setInterval(() => this.tick(), 100);
    this.messages('Suivi caméra actif : je cherche la personne.');
    return true;
  }

  /** Désactive le suivi et arrête le rover. Sans effet si déjà arrêté (sauf libération de la caméra). */
  desactiver(raison = '') {
    const etait = this.actif;
    this._jeton++;
    this.actif = false;
    clearInterval(this._minuterie);
    this._minuterie = null;
    this.detecteur.arreter();
    this.suivi.arreter();
    if (etait) {
      this.pilote.maj('suivi', { x: 0, y: 0, w: 0 }); // le Pilote envoie STOP tout de suite si le suivi roulait
      if (this._aBouge && this.liaisonOk()) this.envoyerStop();
      this._aBouge = false;
      this.pilote.monde = this._mondeAvant;
      this.messages(raison ? `Suivi caméra arrêté : ${raison}` : 'Suivi caméra arrêté.');
    }
    this._liberer();
  }

  _liberer() {
    this._camPropre?.fermer();
    this._camPropre = null;
  }

  /** Bouton : active ou désactive. Renvoie une promesse de l'état final. */
  async basculer() {
    if (this.actif) { this.desactiver('arrêt demandé'); return false; }
    return this.activer();
  }

  /** Distance cible (m) demandée par le PC (ou réglée localement). */
  fixerDistance(m) { this.suivi.fixerDistance(m); }

  /** Garde de sécurité, appelée à chaque image et à chaque tic : tout ce qui arrête le suivi passe ici. */
  _gardes() {
    if (!this.actif) return false;
    if (!this.liaisonOk()) { this.desactiver('liaison avec le rover perdue'); return false; }
    if (this.urgence()) { this.desactiver("arrêt d'urgence ou obstacle"); return false; }
    return true;
  }

  _surDetections({ detections, largeur, hauteur, t }) {
    if (!this._gardes()) return;
    this._majCran();
    const cmd = this.suivi.observer({ detections, largeur, hauteur, t });
    if (cmd) { this._envoyer(cmd); this._perduDit = false; }
  }

  /** Tic régulier : gère la perte de la personne (commande nulle à 1,0 s, plus rien ensuite). */
  tick(t = this.horloge()) {
    if (!this._gardes()) return;
    this._majCran();
    const cmd = this.suivi.mettreAJour(t);
    if (cmd) this._envoyer(cmd);
    if (this.suivi.etat === 'perdue' && !this._perduDit) {
      this._perduDit = true;
      this.messages('Personne perdue : commande nulle, le rover attend.');
    }
  }
}
