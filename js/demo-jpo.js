// demo-jpo.js — la « Démo JPO » : enchaîne des étapes (annonce, commandes texte au rover, durée)
// pour qu'un présentateur n'ait rien à piloter. Séquenceur pur : aucun DOM ici, aucun réseau.
// L'horloge, l'envoi des commandes et l'état du rover sont injectés. L'appelant appelle `tic()`
// régulièrement (une fois par ~250 ms) : le temps est lu sur l'horloge, pas compté en ticks.

import { MODES_FR } from './icones.js';

/** Arrêt propre entre deux étapes : « mode arret », puis cette pause, puis l'étape suivante. */
export const PAUSE_ARRET_MS = 1500;
/** Sous ce seuil (rail au repos), la démo ne démarre pas et s'arrête si la tension reste basse. */
export const TENSION_MINI = 5.6;
/** Tension basse tenue plus longtemps que ce délai : la démo s'arrête (une chute sous charge ne suffit pas). */
export const TENSION_DEBOUNCE_MS = 2000;
/** Lectures à 3 V ou moins : capteur absent ou valeur nulle, ignorées (même règle que le Turbo). */
export const TENSION_IGNOREE_SOUS = 3;
/** Un intervalle entre deux ticks ne compte jamais plus que ceci (réveil d'un téléphone : pas trois étapes d'un coup). */
const DT_MAX_MS = 1000;

/** Raisons de fin, passées à surFin(raison). */
export const RAISONS = {
  FIN: 'fin', ARRET: 'arret', URGENCE: 'urgence', LIAISON: 'liaison', TENSION: 'tension', ENVOI: 'envoi',
};

const COMMANDE_ARRET = 'mode arret';

/** Une commande connue : « infos », ou « mode <nom> » (+ durée facultative) avec un nom présent dans MODES_FR. */
export function commandeConnue(texte) {
  if (texte === 'infos') return true;
  const m = /^mode (\S+)(?: (\d+(?:\.\d+)?))?$/.exec(texte);
  return Boolean(m && Object.hasOwn(MODES_FR, m[1]));
}

const aModeAnnonce = (nom) => (ctx) => Array.isArray(ctx.modes) && ctx.modes.includes(nom);

/**
 * Étapes par défaut (modifiables). `condition(ctx)` est évaluée à l'entrée de l'étape : si elle est
 * fausse, l'étape est sautée sans envoyer ni « mode arret » ni pause (le mode n'est pas annoncé
 * par le rover, mieux vaut passer que laisser 90 s de silence devant des visiteurs).
 */
export const ETAPES_DEFAUT = [
  {
    titre: 'Bonjour !',
    annonce: "Bonjour ! Je suis un petit robot. Je vais vous montrer ce que je sais faire.",
    commandes: ['infos'],
    duree: 6,
  },
  {
    titre: 'Je dessine la salle',
    annonce: "Je roule et je dessine la salle au fur et à mesure, grâce à mon capteur à ultrasons.",
    commandes: ['mode explorer 90'],
    duree: 90,
    condition: aModeAnnonce('explorer'),
  },
  {
    titre: 'Je reviens à ma base',
    annonce: "Maintenant, je rentre à ma base de recharge.",
    commandes: ['mode base'],
    duree: 30,
    condition: aModeAnnonce('base'),
  },
  {
    titre: 'Je te suis !',
    annonce: "Placez-vous devant moi, je vous suis comme un chien fidèle !",
    commandes: ['mode chien'],
    duree: 90,
    condition: aModeAnnonce('chien'),
  },
  {
    titre: 'Merci !',
    annonce: "Merci de votre visite ! À bientôt sur le stand.",
    commandes: [COMMANDE_ARRET],
    duree: 8,
  },
];

/**
 * Le séquenceur.
 * - etapes : tableau d'étapes (voir ETAPES_DEFAUT) ;
 * - envoyer(texte) -> booléen : envoie une commande texte au rover ;
 * - lire() -> { connecte, tension, modes } : état courant du rover (tension peut être absente) ;
 * - horloge() -> millisecondes (performance.now() par défaut) ;
 * - surEtape(etape, index, nombre) et surFin(raison) : rappels.
 */
export class DemoJpo {
  constructor({
    etapes = ETAPES_DEFAUT,
    envoyer,
    lire,
    horloge = () => performance.now(),
    surEtape = () => {},
    surFin = () => {},
  }) {
    this.etapes = etapes.map((e) => ({ ...e, commandes: [...(e.commandes ?? [])] }));
    this.envoyerBrut = envoyer;
    this.lire = lire;
    this.horloge = horloge;
    this.surEtape = surEtape;
    this.surFin = surFin;
    this.reinitialiser();
  }

  reinitialiser() {
    this.enCours = false;
    this.pause = false;
    this.i = -1;
    this.phase = 'etape'; // 'etape' | 'arret'
    this.ecoule = 0; // ms écoulées dans la phase courante (hors pause)
    this.dernier = null;
    this.basseDepuis = null;
    this.passees = 0; // ms des phases terminées
  }

  get actif() { return this.enCours; }

  /** Durée totale prévue (étapes + arrêts), en ms. */
  get totalMs() { return this.etapes.reduce((s, e) => s + e.duree * 1000 + PAUSE_ARRET_MS, 0); }

  /** Ce que l'écran doit afficher. */
  vue() {
    const e = this.etapes[this.i] ?? null;
    const dureePhase = this.phase === 'etape' ? (e?.duree ?? 0) * 1000 : PAUSE_ARRET_MS;
    const ecouleTotal = Math.min(this.totalMs, this.passees + this.ecoule);
    return {
      actif: this.enCours,
      enPause: this.pause,
      phase: this.phase,
      index: Math.max(0, this.i),
      nombre: this.etapes.length,
      titre: this.enCours ? (e?.titre ?? '') : '',
      annonce: this.enCours && this.phase === 'etape' ? (e?.annonce ?? '') : '',
      progressionEtape: dureePhase > 0 ? Math.min(1, this.ecoule / dureePhase) : 0,
      tempsRestantEtape: Math.max(0, Math.ceil((dureePhase - this.ecoule) / 1000)),
      progression: this.totalMs > 0 ? ecouleTotal / this.totalMs : 0,
      tempsRestant: this.enCours ? Math.max(0, Math.ceil((this.totalMs - ecouleTotal) / 1000)) : 0,
    };
  }

  /** Démarre. Renvoie { ok: true } ou { ok: false, raison } (pas de liaison, pas de modes, tension basse). */
  demarrer() {
    if (this.enCours) return { ok: false, raison: 'deja' };
    const etat = this.lireSur();
    if (!etat.connecte) return { ok: false, raison: 'liaison' };
    if (!Array.isArray(etat.modes) || etat.modes.length === 0) return { ok: false, raison: 'modes' };
    if (typeof etat.tension === 'number' && etat.tension > TENSION_IGNOREE_SOUS && etat.tension < TENSION_MINI) {
      return { ok: false, raison: 'tension' };
    }
    this.reinitialiser();
    this.enCours = true;
    this.dernier = this.horloge();
    this.prochaineEtape(); // entre dans la première étape (condition comprise)
    return { ok: true };
  }

  /** Une étape à la fois : appelé régulièrement pendant la démo. */
  tic() {
    if (!this.enCours) return;
    const etat = this.lireSur();
    if (!etat.connecte) { this.terminer(RAISONS.LIAISON); return; }
    const t = this.horloge();
    if (typeof etat.tension === 'number' && etat.tension > TENSION_IGNOREE_SOUS && etat.tension < TENSION_MINI) {
      if (this.basseDepuis === null) this.basseDepuis = t;
      else if (t - this.basseDepuis >= TENSION_DEBOUNCE_MS) { this.terminer(RAISONS.TENSION); return; }
    } else if (typeof etat.tension === 'number' && etat.tension >= TENSION_MINI) {
      this.basseDepuis = null;
    }
    this.avancer(t);
    if (this.pause) return; // en pause, le temps ne compte pas et rien ne change
    if (this.phase === 'etape' && this.ecoule >= this.etapes[this.i].duree * 1000) {
      this.passerArret();
    } else if (this.phase === 'arret' && this.ecoule >= PAUSE_ARRET_MS) {
      this.prochaineEtape();
    }
  }

  /** Met la démo en pause : le rover s'arrête, le temps se fige. */
  pauser() {
    if (!this.enCours || this.pause) return;
    this.avancer(this.horloge());
    this.pause = true;
    if (this.phase === 'etape') this.ecrire(COMMANDE_ARRET);
  }

  /** Reprend : les commandes de l'étape sont renvoyées, le temps restant continue. */
  reprendre() {
    if (!this.enCours || !this.pause) return;
    this.avancer(this.horloge()); // compte jusqu'à maintenant, pause encore vraie : ne compte rien
    this.pause = false;
    if (this.phase === 'etape' && !this.envoyerCommandes(this.etapes[this.i])) this.terminer(RAISONS.ENVOI);
  }

  /** Passe à l'étape suivante (arrêt propre d'abord, sauf pendant la pause d'arrêt : on enchaîne tout de suite). */
  passer() {
    if (!this.enCours) return;
    if (this.phase === 'etape') this.passerArret();
    else this.prochaineEtape();
  }

  /** Arrêt demandé par le présentateur. */
  arreter() { this.terminer(RAISONS.ARRET); }

  /** Arrêt d'urgence déclenché (ou rover en urgence) : on s'arrête tout de suite. */
  urgence() { this.terminer(RAISONS.URGENCE); }

  // ---- interne -----------------------------------------------------------

  lireSur() {
    const e = this.lire() ?? {};
    return { connecte: Boolean(e.connecte), tension: e.tension, modes: e.modes ?? [] };
  }

  /** Ajoute le temps écoulé depuis le dernier appel (plafonné), sauf en pause. */
  avancer(t) {
    const dt = this.dernier === null ? 0 : Math.min(Math.max(t - this.dernier, 0), DT_MAX_MS);
    if (!this.pause) this.ecoule += dt;
    this.dernier = t;
  }

  passerArret() {
    this.passees += this.etapes[this.i].duree * 1000;
    if (!this.ecrire(COMMANDE_ARRET)) { this.terminer(RAISONS.ENVOI); return; }
    this.phase = 'arret';
    this.ecoule = 0;
  }

  /** Va à l'étape suivante en sautant celles dont la condition est fausse. Une seule étape par appel. */
  prochaineEtape() {
    if (this.phase === 'arret') this.passees += PAUSE_ARRET_MS;
    this.i += 1;
    while (this.i < this.etapes.length && this.etapes[this.i].condition && !this.etapes[this.i].condition(this.lireSur())) {
      this.i += 1;
    }
    if (this.i >= this.etapes.length) { this.terminer(RAISONS.FIN); return; }
    this.phase = 'etape';
    this.ecoule = 0;
    const e = this.etapes[this.i];
    this.surEtape(e, this.i, this.etapes.length);
    if (!this.pause && !this.envoyerCommandes(e)) this.terminer(RAISONS.ENVOI);
  }

  envoyerCommandes(etape) {
    return etape.commandes.every((c) => this.ecrire(c));
  }

  ecrire(texte) {
    try { return Boolean(this.envoyerBrut(texte)); } catch { return false; }
  }

  terminer(raison) {
    if (!this.enCours) return;
    if (raison !== RAISONS.FIN && raison !== RAISONS.ENVOI) this.ecrire(COMMANDE_ARRET);
    this.reinitialiser();
    this.surFin(raison);
  }
}
