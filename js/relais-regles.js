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
export const ETAT_RELAIS = { ROVER_CONNECTE: 1, ROVER_ABSENT: 2, ARRET_SILENCE: 3 };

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
