// relais-regles.js — les règles de sécurité du relais, sans réseau (donc testables) :
//   - ce que le poste de contrôle (PC) a le droit d'envoyer au rover à travers le téléphone ;
//   - la surveillance du silence : si le poste se tait pendant qu'une consigne de marche est en cours, le rover s'arrête.

import { T } from './protocole.js';

/** Trame de service du relais (téléphone -> poste) : [0xF0, état]. */
export const T_RELAIS = 0xf0;
/** Trame d'accueil (poste -> téléphone) : « je suis là, dis-moi l'état du rover » (renvoyée jusqu'à la réponse). */
export const T_HELLO = 0xf1;
/** Demande de vidéo (poste -> téléphone) : [0xF2, 1] démarre la caméra du téléphone, [0xF2, 0] l'arrête. */
export const T_VIDEO = 0xf2;
/** Info vidéo (téléphone -> poste) : [0xF3, texte UTF-8] = nom de la caméra en service. [0xF2, 2] (poste -> téléphone) = caméra suivante. */
export const T_VIDEO_INFO = 0xf3;
/** Suivi caméra (poste -> téléphone) : [0xF4, 1] activer, [0xF4, 0] arrêter, [0xF4, 2, d] distance cible en dm. Jamais transmis au rover. */
export const T_SUIVI = 0xf4;
export const SUIVI = { ARRETER: 0, ACTIVER: 1, DISTANCE: 2 };
/** Distance cible (m) -> décimètres dans un octet, bornée à 0,3…5 m. */
export function encoderDistanceSuivi(m) { return Math.max(3, Math.min(50, Math.round((Number(m) || 1) * 10))); }
export function decoderDistanceSuivi(o) { return o >= 3 && o <= 50 ? o / 10 : 1; }
export const ETAT_RELAIS = { ROVER_CONNECTE: 1, ROVER_ABSENT: 2, ARRET_SILENCE: 3 };

// Sous-commandes vidéo « pro » (poste -> téléphone, T_VIDEO) : [6, zoom×10] [7, 0|1] torche, [8, 0|1] mise au point verrouillée,
// [9, 2×EV+8] exposition (demi-pas). Le téléphone borne chaque valeur à ce que sa caméra sait faire.
export const VIDEO = { ZOOM: 6, TORCHE: 7, MISE: 8, EXPOSITION: 9 };
/** Taille de la vidéo (hauteur) <-> octet de la sous-commande [5, o] : 0 = 720 (compatible), 1 = 1080, 2 = 540, 3 = 360, 4 = 240. */
const TAILLES = [720, 1080, 540, 360, 240];
export function encoderTaille(h) { const i = TAILLES.indexOf(h); return i >= 0 ? i : (h >= 1080 ? 1 : 0); }
export function decoderTaille(o) { return TAILLES[o] ?? 720; }
/** Zoom (facteur) -> octet : ×10, borné à 1…255 (0,5× = 5). */
export function encoderZoom(z) { return Math.max(1, Math.min(255, Math.round((Number(z) || 1) * 10))); }
export function decoderZoom(o) { return o / 10; }
/** Exposition (EV, −2…+2 par demi-pas) -> octet 4…12 (8 = 0). */
export function encoderExposition(ev) { return Math.max(0, Math.min(255, Math.round((Number(ev) || 0) * 2) + 8)); }
export function decoderExposition(o) { return (o - 8) / 2; }

/** Ramène `v` dans [min, max], arrondi au pas `step` si > 0 (0 = pas libre). */
export function borner(v, { min, max, step = 0 } = {}) {
  let x = Math.min(max, Math.max(min, v));
  if (step > 0) x = Math.round((x - min) / step) * step + min;
  return Math.min(max, Math.max(min, Number(x.toFixed(4))));
}

const paire = (p) => (p && Number.isFinite(p.min) && Number.isFinite(p.max) && p.max > p.min ? [p.min, p.max] : null);

/** Capacités réelles de la caméra (MediaTrackCapabilities) -> JSON annoncé au poste : {"cam":{zoom,torch,ev,focus,nom}}. */
export function capacitesCamera(caps = {}, nom = '') {
  return {
    cam: {
      zoom: paire(caps.zoom),
      torch: caps.torch === true,
      ev: paire(caps.exposureCompensation),
      focus: Array.isArray(caps.focusMode) && caps.focusMode.length > 0,
      nom: String(nom).slice(0, 40), // seul le nom est tronqué, jamais le JSON
    },
  };
}

const normaliserPaire = (p) => (Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && p[1] > p[0] ? [p[0], p[1]] : null);

/**
 * Texte de T_VIDEO_INFO : ancien format (texte libre, « nom w×h ») ou JSON `{"cam":{…}}` (reconnu au premier caractère `{`).
 * Renvoie { cam } pour le JSON valide, sinon { texte }.
 */
export function lireInfoVideo(texte) {
  const t = String(texte ?? '');
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t);
      if (o && typeof o.cam === 'object' && o.cam) {
        const c = o.cam;
        return { cam: { zoom: normaliserPaire(c.zoom), torch: c.torch === true, ev: normaliserPaire(c.ev), focus: c.focus === true, nom: typeof c.nom === 'string' ? c.nom.slice(0, 40) : '' } };
      }
    } catch { /* pas du JSON : on garde le texte */ }
  }
  return { texte: t };
}

/** Quelles commandes afficher pour une caméra donnée (aucune si le téléphone n'a rien annoncé). */
export function commandesVideo(cam) {
  return { zoom: !!cam?.zoom, torche: cam?.torch === true, mise: cam?.focus === true, expo: !!cam?.ev };
}

/** Commandes texte refusées à distance : la mise à jour du firmware (un faux pas peut rendre le rover inutilisable). */
const TEXTES_INTERDITS = /^\s*(bootsel|maj)\b/i; // seuls la mise à jour du firmware est bloquée (sécurité : pas un sujet ici)

/**
 * Le poste de contrôle peut-il envoyer cette trame au rover ? Autorisé : pilotage (MANETTE, STOP, URGENCE, ALLER),
 * PING, ECHO, et les commandes texte courantes. Refusé : tout le protocole de mise à jour (0x20–0x23), les commandes
 * texte dangereuses, tout type inconnu.
 */
export function autoriserVersRover(trame) {
  if (!trame || trame.length === 0) return false;
  const type = trame[0];
  if (type === T.MANETTE || type === T.STOP || type === T.URGENCE || type === T.ALLER || type === T.PING || type === T.ECHO) return true;
  if (type === T.TEXTE) {
    let texte = '';
    try { texte = new TextDecoder().decode(trame.subarray(1)); } catch { return false; }
    return !TEXTES_INTERDITS.test(texte);
  }
  return false;
}

/** Une MANETTE demande-t-elle de bouger ? (vx, vy, w signés sur un octet chacun, à partir de l'octet 1). */
export function manetteEnMarche(trame) {
  if (trame[0] !== T.MANETTE || trame.length < 4) return false;
  const s = (o) => (o > 127 ? o - 256 : o);
  return s(trame[1]) !== 0 || s(trame[2]) !== 0 || s(trame[3]) !== 0;
}

/**
 * Surveillance du silence du poste. `vu(trame, t)` à chaque trame reçue du poste ; `verifier(t)` régulièrement :
 * renvoie true UNE fois quand il faut arrêter le rover (une consigne de marche est en cours et plus aucune trame
 * depuis `delaiMs`). Une nouvelle trame du poste réarme la surveillance.
 */
export class VeilleurSilence {
  constructor(delaiMs = 350) {
    this.delaiMs = delaiMs;
    this.dernier = null;
    this.enMarche = false;
    this.arretDit = false;
  }

  vu(trame, t) {
    this.dernier = t;
    this.arretDit = false;
    if (trame[0] === T.MANETTE) this.enMarche = manetteEnMarche(trame);
    else if (trame[0] === T.STOP || trame[0] === T.URGENCE) this.enMarche = false;
  }

  verifier(t) {
    if (!this.enMarche || this.arretDit || this.dernier === null) return false;
    if (t - this.dernier < this.delaiMs) return false;
    this.arretDit = true;
    this.enMarche = false;
    return true;
  }
}
