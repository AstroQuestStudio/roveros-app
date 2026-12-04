// relais-video.js — le retour vidéo du téléphone vers le PC, par les relais Internet (relais-mqtt.js), sur une connexion
// SÉPARÉE de celle des commandes (sinon les images retarderaient les ordres de pilotage).
//
// Deux formats, choisis automatiquement par le téléphone :
//   • H.264 matériel (WebCodecs, l'encodeur de la puce du téléphone) : 1280 × 720, 30 ou 60 images/s, 1 à 8 Mbit/s,
//     débit adapté en continu à ce que la liaison encaisse (les relais publics tiennent ~3 Mbit/s sans perte, mesuré) ;
//   • JPEG image par image (secours si WebCodecs/H.264 manque) : grand côté 400 px, 8 images/s.
// Message vidéo = un octet de type puis les données : 1 = image clé H.264, 2 = image H.264, JPEG = commence par FF D8.
//
//   - l'émetteur (téléphone) ne filme que si le PC le demande (trame T_VIDEO) ; en H.264 il jette les images quand la
//     liaison sature (jamais d'arriéré = pas de latence qui s'accumule) ;
//   - le récepteur (PC) décode en continu, saute au besoin jusqu'à la prochaine image clé, et redemande une clé si un
//     décodage échoue.

import { SessionMqtt } from './relais-mqtt.js';
import { borner, capacitesCamera } from './relais-regles.js';
import { RELAIS_MQTT } from './mqtt-mini.js';

const COTE_LONG = 400; // JPEG de secours : grand côté de l'image
const QUALITE = 0.5;
const INTERVALLE_JPEG_MS = 125; // 8 images/s au plus
const EN_ATTENTE_MAX_JPEG = 30 * 1024;
const DEBIT_MIN = 1_500_000;
const DEBIT_MAX = 16_000_000;
const SATURE_OCTETS = 300 * 1024; // au-delà : on jette les images
const INTERVALLE_CLE_MS = 3000;
const FICTIVE = typeof location !== 'undefined' && /[?&]camerafictive=1\b/.test(location.search); // essai sans caméra : motif animé

export const TYPE_CLE = 1;
export const TYPE_DELTA = 2;
export const TYPE_CONFIG = 3; // [3, codec en UTF-8] : annonce le profil H.264 avant une image clé

/**
 * Échelle de qualité, de la meilleure à la plus légère. Quand la liaison sature malgré le débit au plus bas du niveau, la vidéo
 * descend d'un cran (taille et cadence) : les ordres de pilotage passent toujours en premier. Elle remonte (jamais au-dessus du
 * profil choisi au poste) après 20 s sans gêne.
 */
export const ECHELLE = [
  { hauteur: 1080, fps: 60, depart: 7_000_000, min: 2_500_000, max: 10_000_000 },
  { hauteur: 1080, fps: 30, depart: 6_000_000, min: 2_000_000, max: 10_000_000 },
  { hauteur: 720, fps: 60, depart: 3_500_000, min: 1_500_000, max: 5_000_000 },
  { hauteur: 720, fps: 30, depart: 3_000_000, min: 1_000_000, max: 5_000_000 },
  { hauteur: 540, fps: 30, depart: 1_600_000, min: 600_000, max: 3_000_000 },
  { hauteur: 360, fps: 24, depart: 800_000, min: 300_000, max: 1_500_000 },
  { hauteur: 240, fps: 15, depart: 350_000, min: 120_000, max: 700_000 },
];

/** Indice du niveau de l'échelle pour cette taille et cette cadence (le plus proche en dessous si la combinaison n'existe pas). */
export function niveauPour(hauteur, fps) {
  const exact = ECHELLE.findIndex((l) => l.hauteur === hauteur && l.fps === fps);
  if (exact >= 0) return exact;
  const i = ECHELLE.findIndex((l) => l.hauteur <= hauteur && l.fps <= fps);
  return i >= 0 ? i : ECHELLE.length - 1;
}

/** Hauteur acceptée parmi 1080 / 720 / 540 / 360 / 240 (la plus grande qui ne dépasse pas la demande). */
export function hauteurPermise(h) { return h >= 1080 ? 1080 : h >= 720 ? 720 : h >= 540 ? 540 : h >= 360 ? 360 : 240; }
/** Cadence acceptée : 60, 30, 24 ou 15 i/s. */
export function fpsPermis(f) { return f >= 60 ? 60 : f >= 30 ? 30 : f >= 24 ? 24 : 15; }

/** Débit de départ selon la taille et la cadence (le débit s'adapte ensuite à la liaison). */
export function debitDepart(hauteur, fps) {
  return ECHELLE[niveauPour(hauteur, fps)].depart;
}

/**
 * Décision de niveau, une fois par seconde : -1 = monter en qualité, +1 = descendre, 0 = rester.
 * @param {number} niveau  niveau actuel ; @param {number} plafond  niveau choisi au poste (on ne monte pas au-dessus)
 * @param {number} saturesS  secondes de suite où la file sature alors que le débit est déjà au plus bas du niveau
 * @param {number} bonnesS  secondes de suite où tout passe au débit maximal du niveau
 * @param {boolean} montePermis  faux juste après une descente (évite de monter et redescendre en boucle)
 */
export function decisionNiveau({ niveau, plafond, saturesS, bonnesS, montePermis = true }) {
  if (saturesS >= 3 && niveau < ECHELLE.length - 1) return 1;
  if (bonnesS >= 20 && niveau > plafond && montePermis) return -1;
  return 0;
}

/**
 * Plafond de débit : 5 Mbit/s en 720p, 10 Mbit/s en 1080p. Au-delà la file d'attente du Wi-Fi du téléphone grossit et retarde AUSSI
 * les ordres de pilotage (latence de 110 ms portée à 200 ms avec 7 Mbit/s de vidéo, mesuré).
 */
export function debitMax(hauteur) { return hauteur >= 1080 ? 10_000_000 : hauteur >= 720 ? 5_000_000 : hauteur >= 540 ? 3_000_000 : hauteur >= 360 ? 1_500_000 : 700_000; }

/** Niveau H.264 (hexadécimal) assez haut pour cette taille et cette cadence (macroblocs/seconde). */
export function niveauH264(largeur, hauteur, fps) {
  const mbs = Math.ceil(largeur / 16) * Math.ceil(hauteur / 16) * fps;
  if (mbs <= 108000) return '1F'; // 3.1
  if (mbs <= 245760) return '28'; // 4.0
  if (mbs <= 522240) return '2A'; // 4.2
  return '32'; // 5.0
}

/** Chaînes de codec à essayer, de la meilleure qualité à la plus compatible : High, Main, Baseline. */
export function codecsH264(largeur, hauteur, fps) {
  const n = niveauH264(largeur, hauteur, fps);
  return [`avc1.6400${n}`, `avc1.4D00${n}`, `avc1.42E0${n}`];
}

/** Demande la permission de la caméra une fois (au lancement du relais, quand le téléphone est encore en main). */
export async function autoriserCamera() {
  if (FICTIVE) return 'fictive';
  if (!navigator.mediaDevices?.getUserMedia) return 'indisponible';
  try {
    const flux = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    flux.getTracks().forEach((p) => p.stop());
    return 'accordee';
  } catch (e) {
    return e?.name === 'NotAllowedError' ? 'refusee' : 'absente';
  }
}

/** Le téléphone sait-il encoder du H.264 (WebCodecs) à cette taille ? Renvoie la configuration acceptée ou null. */
export async function configH264(largeur, hauteur, fps, debit) {
  if (typeof VideoEncoder === 'undefined') return null;
  for (const codec of codecsH264(largeur, hauteur, fps)) {
    for (const materiel of ['prefer-hardware', 'no-preference']) {
      const cfg = { codec, width: largeur, height: hauteur, bitrate: debit, framerate: fps, latencyMode: 'realtime', hardwareAcceleration: materiel, avc: { format: 'annexb' } };
      try {
        const sup = await VideoEncoder.isConfigSupported(cfg);
        if (sup?.supported) return sup.config;
      } catch { /* essai suivant */ }
    }
  }
  return null;
}

/** Débit suivant selon l'arriéré d'envoi : on baisse vite quand ça sature, on remonte doucement quand tout passe. */
export function adapterDebit(debit, enAttenteOctets, secondesCalmes, plafond = DEBIT_MAX, plancher = DEBIT_MIN) {
  if (enAttenteOctets > 100 * 1024) return { debit: Math.max(plancher, Math.round(debit * 0.7)), calmes: 0 };
  if (enAttenteOctets < 8 * 1024 && secondesCalmes >= 4) return { debit: Math.min(plafond, Math.round(debit * 1.15)), calmes: 0 };
  return { debit, calmes: enAttenteOctets < 8 * 1024 ? secondesCalmes + 1 : 0 };
}

export class EmetteurVideo extends EventTarget {
  /** @param {number} indiceRelais  le relais sur lequel le poste écoute la vidéo (un seul : les images ne sont pas dupliquées) */
  constructor(code, indiceRelais = 0) {
    super();
    this.code = code;
    this.indiceRelais = indiceRelais;
    this.session = new SessionMqtt({ role: 'telephone', flux: 'video', relais: [RELAIS_MQTT[indiceRelais] ?? RELAIS_MQTT[0]] });
    this.actif = false;
    this.envoyees = 0;
    this.mode = null; // 'h264' | 'jpeg'
    this.fps = 60; // 720p à 60 i/s par défaut (préféré à 1080p à 30 i/s : plus fluide au pilotage)
    this.hauteur = 720; // 720 ou 1080 (hauteur du plus petit côté : l'image garde le format réel de la caméra)
    this.debit = debitDepart(720, 60);
    this._flux = null;
    this._video = null;
    this._canvas = null;
    this._minuterie = null;
    this._demarre = false;
    this._encodeur = null;
    this._lecteur = null;
    this._cleDemandee = true;
    this._dernierEnvoi = 0;
    this._garde = null;
    this._adapt = null;
    this._calmes = 0;
    this._plafond = niveauPour(720, 60); // niveau choisi au poste : l'adaptation automatique ne monte pas au-dessus
    this._saturesS = 0; this._bonnesS = 0; this._interdit = null; // adaptation automatique de la qualité
    this.cameras = [];
    this.indexCamera = -1; // -1 : caméra arrière par défaut
    // réglages demandés par le poste, mémorisés : réappliqués à chaque ouverture de caméra, bornés à ses capacités
    this.zoom = null; this.torche = null; this.verrou = null; this.exposition = null;
    this._cap = null; // JSON des capacités de la caméra en service (annoncé au poste)
    this._voulu = null; this._enCours = null; this._refaire = false; this._ouverture = null;
  }

  _noter(t) { this.dispatchEvent(new CustomEvent('journal', { detail: t })); }

  /** Dernière image partie il y a plus de `ms` ms ? (caméra figée, encodeur arrêté, piste coupée par Android…) */
  _fige(ms) { return performance.now() - this._dernierEnvoi > ms; }

  /** Rouvre la caméra et l'encodeur sans toucher à la connexion. */
  async _redemarrer() {
    if (!this.actif || this._redemarrage) return;
    this._redemarrage = true;
    try {
      this._arreterEncodeur();
      clearTimeout(this._minuterie);
      await this._ouvrirCamera();
      this._dernierEnvoi = performance.now();
      if (!(await this._lancerH264())) this._lancerJpeg();
    } catch (e) {
      this._noter(`Redémarrage de la caméra impossible (${e?.name ?? e}).`);
    } finally { this._redemarrage = false; }
  }

  async demarrer() {
    if (this.actif) {
      // un poste arrive : nouvelle image clé ; et si rien ne part depuis 2 s la caméra est figée (écran éteint, autre appli, piste
      // coupée) : on la redémarre, sinon le PC attend une vidéo qui ne viendra jamais
      if (this._fige(2000)) { this._noter('Aucune image depuis 2 s : redémarrage de la caméra…'); await this._redemarrer(); } else this._cleDemandee = true;
      this._annoncer(); // un nouveau poste ne connaît pas encore les capacités de la caméra
      return;
    }
    this.actif = true;
    this._dernierEnvoi = performance.now();
    clearInterval(this._garde);
    this._garde = setInterval(() => {
      if (this.actif && this.session.ouvert && this._fige(4000)) { this._noter('Vidéo figée : redémarrage de la caméra…'); this._redemarrer(); }
    }, 1500);
    if (!this._demarre) { this._demarre = true; await this.session.demarrer(this.code); }
    this._canvas = document.createElement('canvas');
    this._canvas.width = 400;
    this._canvas.height = 225;
    try {
      await this._ouvrirCamera();
    } catch (e) {
      this.actif = false;
      this._noter(`Caméra indisponible (${e?.name ?? e}) : autorisez-la dans les réglages du site.`);
      return;
    }
    if (await this._lancerH264()) return;
    this._lancerJpeg();
  }

  /** Ouvre la caméra choisie (par défaut l'arrière) et annonce son nom. En essai : un motif animé fait office de caméra. */
  /** Une seule ouverture de caméra à la fois (demande de cadence, changement de caméra et démarrage ne se chevauchent pas). */
  _ouvrirCamera() {
    const suite = (this._ouverture ?? Promise.resolve()).catch(() => {}).then(() => this._ouvrirCameraBrut());
    this._ouverture = suite;
    return suite;
  }

  async _ouvrirCameraBrut() {
    this._flux?.getTracks().forEach((p) => p.stop());
    if (FICTIVE) {
      const cv = document.createElement('canvas');
      cv.width = this.hauteur >= 1080 ? 1920 : 1280; cv.height = this.hauteur;
      const ctx = cv.getContext('2d');
      clearInterval(this._motifTimer);
      this._motifTimer = setInterval(() => this._motif(ctx, cv.width, cv.height), 1000 / this.fps);
      this._flux = cv.captureStream(this.fps);
      this._noter('Caméra fictive (essai).');
      this._memoriserCapacites(this._flux.getVideoTracks()[0], 'caméra fictive');
      return;
    }
    const base = { width: { ideal: 2 * Math.round(this.hauteur * 16 / 18) }, height: { ideal: this.hauteur }, frameRate: { ideal: this.fps } };
    const video = this.indexCamera >= 0 && this.cameras[this.indexCamera]
      ? { ...base, deviceId: { exact: this.cameras[this.indexCamera].deviceId } }
      : { ...base, facingMode: 'environment' };
    this._flux = await navigator.mediaDevices.getUserMedia({ video });
    if (!this._video) {
      this._video = document.createElement('video');
      this._video.muted = true;
      this._video.playsInline = true;
    }
    this._video.srcObject = this._flux;
    await this._video.play();
    const piste = this._flux.getVideoTracks()[0];
    const nom = piste?.label || 'caméra';
    const r = piste?.getSettings?.() ?? {};
    this._noter(`Caméra : ${nom} (${r.width ?? '?'}×${r.height ?? '?'} à ${Math.round(r.frameRate ?? 0)} i/s).`);
    this.dispatchEvent(new CustomEvent('info', { detail: `${nom} ${r.width ?? ''}×${r.height ?? ''}` }));
    this._memoriserCapacites(piste, nom);
    await this._appliquer();
    piste?.addEventListener('ended', () => { if (this.actif) { this._noter('La caméra a été coupée (autre application ?) : redémarrage…'); this._redemarrer(); } });
  }

  // ---------------- H.264 ----------------

  async _lancerH264() {
    const piste = this._flux?.getVideoTracks()[0];
    if (!piste || typeof MediaStreamTrackProcessor === 'undefined') return false;
    const r = piste.getSettings?.() ?? {};
    const config = await configH264(r.width || 1280, r.height || 720, this.fps, this.debit);
    this._codec = config?.codec;
    if (!config) return false;
    this._encodeur = new VideoEncoder({
      output: (chunk) => this._sortieH264(chunk),
      error: (e) => { this._noter(`Encodeur H.264 en échec (${e?.message ?? e}) : retour au JPEG.`); this._arreterEncodeur(); this._lancerJpeg(); },
    });
    this._configEncodeur = config;
    this._encodeur.configure(config);
    this.mode = 'h264';
    const profil = config.codec.startsWith('avc1.64') ? 'High' : config.codec.startsWith('avc1.4D') ? 'Main' : 'Baseline';
    this._noter(`Vidéo H.264 ${profil} ${config.width}×${config.height} à ${this.fps} i/s, ${(this.debit / 1e6).toFixed(1)} Mbit/s (${config.hardwareAcceleration === 'prefer-hardware' ? 'encodeur matériel' : 'encodage logiciel'}).`);
    this.dispatchEvent(new CustomEvent('info', { detail: `H.264 ${profil} ${config.width}×${config.height} ${this.fps} i/s` }));
    this._lecteur = new MediaStreamTrackProcessor({ track: piste }).readable.getReader();
    this._boucleH264(this._lecteur);
    this._calmes = 0;
    clearInterval(this._adapt);
    this._adapt = setInterval(() => this._adapterDebit(), 1000);
    return true;
  }

  async _boucleH264(lecteur) {
    let derniereCle = 0;
    try {
      while (this.actif && this.mode === 'h264' && this._lecteur === lecteur) {
        const { value: image, done } = await lecteur.read();
        if (done) break;
        try {
          const maintenant = performance.now();
          const sature = this.session.enAttente > SATURE_OCTETS || (this._encodeur?.encodeQueueSize ?? 0) > 3;
          if (!sature && this._encodeur?.state === 'configured') {
            const cle = this._cleDemandee || maintenant - derniereCle > INTERVALLE_CLE_MS;
            if (cle) { derniereCle = maintenant; this._cleDemandee = false; }
            this._encodeur.encode(image, { keyFrame: cle });
          }
        } finally { image.close(); }
      }
    } catch { /* piste arrêtée */ }
  }

  _sortieH264(chunk) {
    if (chunk.type === 'key' && this._codec) { // le poste doit connaître le profil avant l'image clé
      const c = new TextEncoder().encode(this._codec);
      const cfg = new Uint8Array(1 + c.length);
      cfg[0] = TYPE_CONFIG;
      cfg.set(c, 1);
      this.session.envoyer(cfg);
    }
    const msg = new Uint8Array(1 + chunk.byteLength);
    msg[0] = chunk.type === 'key' ? TYPE_CLE : TYPE_DELTA;
    chunk.copyTo(msg.subarray(1));
    if (this.session.envoyer(msg)) { this.envoyees++; this._dernierEnvoi = performance.now(); }
  }

  _adapterDebit() {
    if (this.mode !== 'h264' || this._encodeur?.state !== 'configured') return;
    const niv = niveauPour(this.hauteur, this.fps);
    const lv = ECHELLE[niv];
    const r = adapterDebit(this.debit, this.session.enAttente, this._calmes, debitMax(this.hauteur), lv.min);
    this._calmes = r.calmes;
    // Qualité automatique : la file sature alors que le débit est déjà au plus bas -> on descend d'un cran ; tout passe au plus haut
    // pendant 20 s -> on remonte (jamais au-dessus du profil choisi au poste, ni juste après une descente).
    const sature = this.session.enAttente > 100 * 1024 || (this._encodeur?.encodeQueueSize ?? 0) > 3;
    this._saturesS = sature && this.debit <= lv.min * 1.05 ? this._saturesS + 1 : 0;
    this._bonnesS = !sature && this.session.enAttente < 8 * 1024 && this.debit >= lv.max * 0.95 ? this._bonnesS + 1 : 0;
    const montePermis = !(this._interdit && this._interdit.niveau === niv - 1 && performance.now() < this._interdit.jusqua);
    const d = decisionNiveau({ niveau: niv, plafond: this._plafond, saturesS: this._saturesS, bonnesS: this._bonnesS, montePermis });
    if (d !== 0) {
      const n = ECHELLE[niv + d];
      this._saturesS = 0; this._bonnesS = 0;
      if (d > 0) this._interdit = { niveau: niv, jusqua: performance.now() + 60_000 };
      this._noter(`Liaison ${d > 0 ? 'chargée' : 'bonne'} : vidéo ${d > 0 ? 'réduite' : 'relevée'} à ${n.hauteur}p ${n.fps} i/s.`);
      this._demanderQualite(n.fps, n.hauteur);
      return;
    }
    if (r.debit !== this.debit) {
      this.debit = r.debit;
      try { this._encodeur.configure({ ...this._configEncodeur, bitrate: this.debit }); this._cleDemandee = true; } catch { /* reconfiguration refusée : on garde */ }
    }
  }

  _arreterEncodeur() {
    clearInterval(this._adapt);
    try { this._lecteur?.cancel(); } catch { /* déjà arrêté */ }
    this._lecteur = null;
    try { if (this._encodeur?.state !== 'closed') this._encodeur?.close(); } catch { /* déjà fermé */ }
    this._encodeur = null;
    if (this.mode === 'h264') this.mode = null;
  }

  /** Le poste demande une cadence (30 ou 60 i/s) et/ou une taille (720 ou 1080) : on rouvre la caméra et l'encodeur. */
  reglerQualite({ fps, hauteur } = {}) {
    const base = this._voulu ?? { fps: this.fps, hauteur: this.hauteur };
    const f = fps === undefined ? base.fps : fpsPermis(fps);
    const h = hauteur === undefined ? base.hauteur : hauteurPermise(hauteur);
    this._plafond = niveauPour(h, f); // le profil choisi au poste devient le plafond de l'adaptation automatique
    this._interdit = null;
    return this._demanderQualite(f, h);
  }

  /** Réouverture de la caméra à cette cadence et cette taille (demande du poste ou adaptation automatique). */
  _demanderQualite(fps, hauteur) {
    this._voulu = { fps, hauteur };
    // un profil envoie cadence et taille d'un coup : une seule réouverture, après 150 ms (les demandes suivantes sont fondues)
    if (this._enCours) { this._refaire = true; return this._enCours; }
    this._enCours = new Promise((r) => setTimeout(r, 150)).then(() => this._boucleQualite());
    return this._enCours;
  }

  async _boucleQualite() {
    try {
      do {
        this._refaire = false;
        const { fps, hauteur } = this._voulu;
        if (!this.actif || (fps === this.fps && hauteur === this.hauteur)) continue;
        this.fps = fps;
        this.hauteur = hauteur;
        this.debit = debitDepart(hauteur, fps);
        this._arreterEncodeur();
        clearTimeout(this._minuterie);
        try { await this._ouvrirCamera(); } catch (e) { this._noter(`Cadence impossible (${e?.name ?? e}).`); continue; }
        if (!(await this._lancerH264())) this._lancerJpeg();
      } while (this._refaire);
    } catch (e) { this._noter(`Réglage vidéo impossible (${e?.name ?? e}).`); } finally { this._enCours = null; }
  }

  reglerFps(fps) { return this.reglerQualite({ fps }); }

  forcerCle() { this._cleDemandee = true; }

  /** Zoom demandé par le poste (facteur, 1 = sans zoom) : mémorisé, appliqué si la caméra le permet. Ne lève jamais d'erreur. */
  async reglerZoom(z) { this.zoom = Number.isFinite(z) ? z : null; await this._appliquer(['zoom']); }
  async reglerTorche(on) { this.torche = on === true; await this._appliquer(['torche']); }
  async reglerMise(verrou) { this.verrou = verrou === true; await this._appliquer(['mise']); }
  async reglerExposition(ev) { this.exposition = Number.isFinite(ev) ? ev : null; await this._appliquer(['exposition']); }

  /** Applique les réglages mémorisés à la piste en service, bornés à ses capacités ; un refus n'en bloque pas un autre. */
  async _appliquer(cles = ['zoom', 'torche', 'mise', 'exposition']) {
    const piste = this._flux?.getVideoTracks?.()[0];
    if (!piste || typeof piste.applyConstraints !== 'function') return;
    let caps = {};
    try { caps = piste.getCapabilities?.() ?? {}; } catch { caps = {}; }
    const essais = [];
    if (cles.includes('zoom') && this.zoom !== null && caps.zoom) essais.push(['zoom', { zoom: borner(this.zoom, caps.zoom) }]);
    if (cles.includes('torche') && this.torche !== null && caps.torch) essais.push(['torche', { torch: this.torche }]);
    if (cles.includes('mise') && this.verrou !== null && Array.isArray(caps.focusMode)) {
      const mode = this.verrou ? 'single-shot' : 'continuous';
      if (caps.focusMode.includes(mode)) essais.push(['mise au point', { focusMode: mode }]);
    }
    if (cles.includes('exposition') && this.exposition !== null && caps.exposureCompensation) essais.push(['exposition', { exposureCompensation: borner(this.exposition, caps.exposureCompensation) }]);
    for (const [nom, c] of essais) {
      try { await piste.applyConstraints({ advanced: [c] }); } catch (e) { this._noter(`Réglage ${nom} refusé par la caméra (${e?.name ?? e}).`); }
    }
  }

  /** Capacités réelles de la caméra : journalisées sur le téléphone et annoncées au poste (événement « capacites »). */
  _memoriserCapacites(piste, nom) {
    let caps = {};
    try { caps = piste?.getCapabilities?.() ?? {}; } catch { caps = {}; }
    this._cap = JSON.stringify(capacitesCamera(caps, nom));
    this._noter(`Capacités caméra : ${this._cap}`);
    this._annoncer();
  }

  _annoncer() { if (this._cap) this.dispatchEvent(new CustomEvent('capacites', { detail: this._cap })); }

  // ---------------- JPEG de secours ----------------

  _lancerJpeg() {
    this.mode = 'jpeg';
    this._noter('Vidéo JPEG (secours : pas d\'encodeur H.264 sur ce navigateur).');
    const ctx = this._canvas.getContext('2d');
    const boucle = async () => {
      if (!this.actif || this.mode !== 'jpeg') return;
      const t0 = performance.now();
      try {
        if (this.session.ouvert && this.session.enAttente < EN_ATTENTE_MAX_JPEG && this._video) {
          const vw = this._video.videoWidth, vh = this._video.videoHeight;
          if (vw && vh) {
            const e = COTE_LONG / Math.max(vw, vh);
            const w = Math.round(vw * e), h = Math.round(vh * e);
            if (this._canvas.width !== w || this._canvas.height !== h) { this._canvas.width = w; this._canvas.height = h; }
          }
          ctx.drawImage(this._video, 0, 0, this._canvas.width, this._canvas.height);
          const blob = await new Promise((r) => this._canvas.toBlob(r, 'image/jpeg', QUALITE));
          if (blob && this.actif && this.session.envoyer(new Uint8Array(await blob.arrayBuffer()))) { this.envoyees++; this._dernierEnvoi = performance.now(); }
        }
      } catch { /* image perdue : la suivante arrive */ }
      this._minuterie = setTimeout(boucle, Math.max(10, INTERVALLE_JPEG_MS - (performance.now() - t0)));
    };
    boucle();
  }

  /** Passe à la caméra suivante (arrière principale, ultra grand-angle, téléobjectif, avant… selon le téléphone). */
  async suivante() {
    if (FICTIVE || !this.actif) return;
    try {
      this.cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      if (this.cameras.length < 2) { this._noter('Une seule caméra disponible sur ce navigateur.'); this.dispatchEvent(new CustomEvent('info', { detail: 'une seule caméra' })); return; }
      const actuelle = this._flux?.getVideoTracks()[0]?.getSettings?.().deviceId;
      const i = this.cameras.findIndex((c) => c.deviceId === actuelle);
      this.indexCamera = (i + 1) % this.cameras.length;
      this._arreterEncodeur();
      await this._ouvrirCamera();
      if (!(await this._lancerH264())) this._lancerJpeg();
    } catch (e) { this._noter(`Changement de caméra impossible (${e?.name ?? e}).`); }
  }

  _motif(ctx, l, h) {
    const t = performance.now() / 1000;
    ctx.fillStyle = '#123';
    ctx.fillRect(0, 0, l, h);
    ctx.fillStyle = '#2dd4bf';
    ctx.fillRect(((t * 300) % (l + 200)) - 200, h / 3, 200, h / 3);
    ctx.fillStyle = '#fff';
    ctx.font = '40px monospace';
    ctx.fillText(`caméra fictive ${t.toFixed(2)} s`, 30, 60);
  }

  arreter() {
    this.actif = false;
    clearInterval(this._garde);
    clearTimeout(this._minuterie);
    clearInterval(this._motifTimer);
    this._arreterEncodeur();
    this._flux?.getTracks().forEach((p) => p.stop());
    this._flux = null;
    this._video = null;
    this.mode = null;
  }

  fermer() {
    this.arreter();
    this.session.fermer();
    this._demarre = false;
  }
}

export class RecepteurVideo extends EventTarget {
  /**
   * @param {(image: Blob | VideoFrame) => void} surImage  chaque image reçue (un VideoFrame est à fermer par l'appelant)
   * @param {() => void} [demanderCle]  appelé quand une nouvelle image clé est nécessaire
   */
  constructor(code, surImage, indiceRelais = 0, demanderCle = () => {}) {
    super();
    this.code = code;
    this.surImage = surImage;
    this.demanderCle = demanderCle;
    this.indiceRelais = indiceRelais;
    this.session = new SessionMqtt({ role: 'poste', flux: 'video', relais: [RELAIS_MQTT[indiceRelais] ?? RELAIS_MQTT[0]] });
    this.recues = 0;
    this.octets = 0;
    this.derniere = 0;
    this.mode = null;
    this._decodeur = null;
    this._codec = null;
    this._attenteCle = true;
    this._horodatage = 0;
    this.session.addEventListener('trame', (ev) => this._message(ev.detail));
  }

  _message(o) {
    if (o.length < 2) return;
    this.octets += o.length;
    if (o[0] === 0xff && o[1] === 0xd8) { // JPEG
      this.recues++;
      this.derniere = performance.now();
      this.mode = 'jpeg';
      this.surImage(new Blob([o], { type: 'image/jpeg' }));
    } else if (o[0] === TYPE_CONFIG) {
      const codec = new TextDecoder().decode(o.subarray(1));
      if (codec !== this._codec) { this._codec = codec; try { this._decodeur?.close(); } catch { /* fermé */ } this._decodeur = null; this._attenteCle = true; }
    } else if (o[0] === TYPE_CLE || o[0] === TYPE_DELTA) this._h264(o);
  }

  _h264(o) {
    if (typeof VideoDecoder === 'undefined') return;
    if (!this._decodeur || this._decodeur.state === 'closed') this._ouvrirDecodeur();
    const cle = o[0] === TYPE_CLE;
    if (this._attenteCle) {
      if (!cle) return; // on attend une image clé pour (re)commencer
      this._attenteCle = false;
    }
    if (this._decodeur.decodeQueueSize > 6 && !cle) { this._attenteCle = true; this.demanderCle(); return; } // en retard : on saute jusqu'à la prochaine clé
    try {
      this._decodeur.decode(new EncodedVideoChunk({ type: cle ? 'key' : 'delta', timestamp: (this._horodatage += 16667), data: o.subarray(1) }));
      this.mode = 'h264';
    } catch { this._attenteCle = true; this.demanderCle(); }
  }

  _ouvrirDecodeur() {
    this._decodeur = new VideoDecoder({
      output: (image) => { this.recues++; this.derniere = performance.now(); this.surImage(image); },
      error: () => { this._attenteCle = true; this.demanderCle(); try { this._decodeur?.close(); } catch { /* fermé */ } this._decodeur = null; },
    });
    this._decodeur.configure({ codec: this._codec ?? 'avc1.42E01F', optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' });
    this._attenteCle = true;
  }

  async demarrer() { await this.session.demarrer(this.code); }

  fermer() {
    this.session.fermer();
    try { if (this._decodeur?.state !== 'closed') this._decodeur?.close(); } catch { /* fermé */ }
    this._decodeur = null;
  }
}
