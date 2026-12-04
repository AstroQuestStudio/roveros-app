// hud-video.js — instruments en surimpression sur la vidéo du rover (poste de contrôle).
//
//   - composerHud(s)   : fonction PURE. À partir de l'état, de la latence, des stats vidéo et de la ligne d'état
//                        (diagnostic.js), elle dit ce qu'il faut afficher et de quelle couleur. Testée sous Node.
//   - HudVideo         : le petit affichage. Il réécrit le DOM à 10 Hz au plus, seulement quand la vidéo est visible,
//                        avec textContent / data-* / une variable CSS (aucun recalcul de mise en page lourd).
//
// Pas de document, de window ni de localStorage au chargement : le module s'importe sous Node.

import { normaliser180 } from './lissage.js';
import { poserTexte, poserDonnee } from './utile.js';

export const SEUILS = {
  tensionAlerte: 6.2, // V : avertissement (ambre)
  tensionDanger: 5.6, // V : même seuil que « batterie faible » dans bord.js et diagnostic.js (rouge)
  distanceOrange: 60, // cm devant : passe à l'orange
  distanceRouge: 30, // cm devant : passe au rouge
  distanceMax: 250, // cm : la jauge est pleine à 0 cm et vide à 2,5 m
  reseauOrange: 120, // ms : au-delà, voyant orange
  reseauRouge: 250, // ms : au-delà, voyant rouge
  fraicheurMs: 2500, // au-delà sans trame ÉTAT, les valeurs du rover ne sont plus affichées
  teteCentree: 20, // ° : le sonar ne compte « devant » que si la tête regarde à peu près droit devant
};

/**
 * Distance à l'obstacle devant, en cm. `libre` (cm, 255 = non regardée) est la mesure « devant » du cœur ;
 * `sonar` ne sert de repli que si la tête regarde droit devant. Renvoie null si aucune mesure utile.
 * 255 renvoyé = « 2,5 m ou plus ».
 */
export function distanceDevant(e) {
  if (!e) return null;
  if (e.libre > 0 && e.libre < 255) return e.libre;
  if (Math.abs(e.tete ?? 0) <= SEUILS.teteCentree && e.sonar > 0 && e.sonar <= 255) return e.sonar;
  return null;
}

/** Couleur de la jauge selon la distance : vert, orange, rouge ; « inconnue » si pas de mesure. */
export function couleurDistance(cm) {
  if (cm === null || cm === undefined) return 'inconnue';
  if (cm < SEUILS.distanceRouge) return 'rouge';
  if (cm < SEUILS.distanceOrange) return 'orange';
  return 'vert';
}

/** Remplissage de la jauge, de 0 (loin) à 1 (collé à l'obstacle). */
export function proximite(cm) {
  if (cm === null || cm === undefined) return 0;
  return Math.min(1, Math.max(0, 1 - cm / SEUILS.distanceMax));
}

export function formaterDistance(cm) {
  if (cm === null || cm === undefined) return '—';
  if (cm >= 255) return '2,5 m ou plus';
  return `${Math.round(cm)} cm`;
}

/** Vitesse : cm/s en entrée, m/s en sortie (comme la barre du haut). */
export function formaterVitesse(cmParS) {
  if (!Number.isFinite(cmParS)) return '— m/s';
  return `${(cmParS / 100).toFixed(2).replace('.', ',')} m/s`;
}

/** Tension : « normal » au-dessus de 6,2 V, ambre en dessous, rouge sous 5,6 V ou si le rover signale une batterie faible. */
export function etatTension(volts, batterieFlag = false) {
  if (!(Number.isFinite(volts) && volts > 0)) return { texte: '— V', niveau: 'inconnu' };
  const texte = `${volts.toFixed(1).replace('.', ',')} V`;
  if (batterieFlag || volts < SEUILS.tensionDanger) return { texte, niveau: 'danger' };
  if (volts < SEUILS.tensionAlerte) return { texte, niveau: 'alerte' };
  return { texte, niveau: 'ok' };
}

/** Cap : texte entre −180° et 180°, et angle de l'aiguille (null si saturé ou inconnu : l'aiguille ne bouge pas). */
export function formaterCap(cap, sature = false) {
  if (sature || !Number.isFinite(cap)) return { texte: '?°', angle: null };
  return { texte: `${Math.round(normaliser180(cap))}°`, angle: normaliser180(cap) };
}

/** Voyant réseau : « ok », « alerte » (> 120 ms), « danger » (> 250 ms ou sans réponse), « inconnu » (pas de mesure). */
export function niveauReseau(ms, sansReponse = false) {
  if (sansReponse) return 'danger';
  if (ms === null || ms === undefined) return 'inconnu';
  if (ms > SEUILS.reseauRouge) return 'danger';
  if (ms > SEUILS.reseauOrange) return 'alerte';
  return 'ok';
}

export function formaterReseau(ms, sansReponse = false) {
  if (sansReponse) return 'sans réponse';
  if (ms === null || ms === undefined) return '— ms';
  return `${Math.round(ms)} ms`;
}

/** Qualité vidéo : « 720p · 60 i/s · 3,5 Mbit/s » ; un morceau inconnu est omis, « — » si tout l'est. */
export function libelleVideo({ hauteur, ips, mbit } = {}) {
  const morceaux = [];
  if (Number.isFinite(hauteur) && hauteur > 0) morceaux.push(`${Math.round(hauteur)}p`);
  if (Number.isFinite(ips)) morceaux.push(`${Math.round(ips)} i/s`);
  if (Number.isFinite(mbit)) morceaux.push(`${mbit.toFixed(1).replace('.', ',')} Mbit/s`);
  return morceaux.length ? morceaux.join(' · ') : '—';
}

/** Image complète de l'affichage, à partir de l'état brut. Tout ce qui vient du rover est grisé dès que la trame est vieille. */
export function composerHud(s = {}) {
  const frais = !!s.etat && s.tEtat !== null && s.tEtat !== undefined
    && s.maintenant - s.tEtat <= SEUILS.fraicheurMs;
  const e = frais ? s.etat : null;
  const cm = frais ? distanceDevant(e) : null;
  const couleur = couleurDistance(cm);
  const cap = formaterCap(e?.cap, !!e?.capSature);
  const tension = frais ? etatTension(e.tension, !!e.flags?.batterie) : etatTension(null);
  const reseau = niveauReseau(s.ms ?? null, !!s.sansReponse);
  return {
    distance: { texte: formaterDistance(cm), couleur, remplissage: proximite(cm) },
    vitesse: frais ? formaterVitesse(e.vitesse) : '— m/s',
    tension,
    cap,
    reseau: { texte: formaterReseau(s.ms ?? null, !!s.sansReponse), niveau: reseau },
    video: libelleVideo(s.video ?? {}),
    etat: { texte: s.ligne?.texte ?? 'En attente du rover…', niveau: s.ligne?.niveau ?? 'neutre' },
  };
}

/** Affichage : un intervalle de 100 ms (10 Hz) tant que la vidéo et le HUD sont visibles. */
export class HudVideo {
  constructor(racine) {
    this.racine = racine;
    const q = (s) => racine.querySelector(s);
    this.el = {
      etat: q('#hud-etat'), etatBoite: q('.hud-etat'),
      distance: q('#hud-distance'), distanceBoite: q('.hud-distance'), barre: q('#hud-distance-barre'),
      vitesse: q('#hud-vitesse'), tension: q('#hud-tension'), tensionBoite: q('.hud-tension'),
      aiguille: q('#hud-aiguille'), cap: q('#hud-cap'),
      reseau: q('#hud-reseau-ms'), voyant: q('#hud-voyant'),
      video: q('#hud-video-txt'),
    };
    this._timer = null;
    this._fournisseur = null;
  }

  /** Démarre le rafraîchissement à 10 Hz ; `fournisseur()` renvoie les entrées de composerHud. */
  demarrer(fournisseur) {
    this._fournisseur = fournisseur;
    if (this._timer !== null) return;
    this.rendre();
    this._timer = setInterval(() => this.rendre(), 100);
  }

  arreter() {
    if (this._timer !== null) clearInterval(this._timer);
    this._timer = null;
  }

  rendre() {
    if (!this._fournisseur) return;
    const m = composerHud({ ...this._fournisseur(), maintenant: performance.now() });
    const el = this.el;
    poserTexte(el.distance, m.distance.texte);
    poserDonnee(el.distanceBoite, 'couleur', m.distance.couleur);
    el.barre.style.setProperty('--p', String(m.distance.remplissage));
    poserTexte(el.vitesse, m.vitesse);
    poserTexte(el.tension, m.tension.texte);
    poserDonnee(el.tensionBoite, 'niveau', m.tension.niveau);
    poserTexte(el.cap, m.cap.texte);
    if (m.cap.angle !== null) el.aiguille.style.setProperty('--cap', `${m.cap.angle}deg`);
    el.aiguille.hidden = m.cap.angle === null;
    poserTexte(el.reseau, m.reseau.texte);
    poserDonnee(el.voyant, 'niveau', m.reseau.niveau);
    poserTexte(el.video, m.video);
    poserTexte(el.etat, m.etat.texte);
    poserDonnee(el.etatBoite, 'niveau', m.etat.niveau);
  }
}
