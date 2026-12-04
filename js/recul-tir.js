// recul-tir.js — le recul du tir : une impulsion douce du rover, en arrière puis en avant, comme le recul d'un char.
// Le mouvement passe par le pilote (manettes.js), source « sons », exactement comme les commandes du PC : il est donc soumis
// aux mêmes sécurités (arrêt d'urgence, liaison, lissage). Ce module ne fait que le SÉQUENCER et DÉCIDER, sans réseau ni DOM :
// l'horloge est injectée, les tests avancent le temps à la main.
//
//   - 200 ms en arrière à 0,25 m/s, puis 200 ms en avant à 0,25 m/s, puis arrêt ;
//   - jamais plus de 0,3 m/s (le pilote envoie un pourcentage de la vitesse max : la fraction tient compte de cette vitesse) ;
//   - pas de rafale : 1,5 s minimum entre deux impulsions ;
//   - toute commande manuelle, arrêt d'urgence, liaison perdue ou obstacle annule l'impulsion immédiatement (tick ou annuler()).

export const RECUL = {
  VITESSE: 0.25, // m/s, en arrière puis en avant
  PLAFOND: 0.3, // m/s : plafond absolu, même si la vitesse max est plus haute
  ARRIERE_MS: 200,
  AVANT_MS: 200,
  CADENCE_MS: 1500, // délai minimum entre deux impulsions
  SONAR_MIN_CM: 50, // un écho plus proche que cela bloque le recul (0 = rien vu, 255 = au-delà de la portée)
  INFO_MAX_MS: 1000, // au-delà, les informations du rover sont trop vieilles pour autoriser un recul
};
/** Drapeaux du rover qui interdisent le recul (un obstacle, un choc, un arrêt, une prise en main). */
export const FLAGS_BLOQUANTS = ['urgence', 'obstacle', 'choc', 'souleve', 'blocage', 'garde'];
export const CLE_RECUL = 'roveros.tir.recul';

/**
 * Fraction de la vitesse max (pour le pilote, en pourcentage) qui donne RECUL.VITESSE, sans dépasser le plafond.
 * Si la vitesse max est plus basse que le recul voulu, la fraction vaut 1 : le recul est alors plus lent, jamais plus rapide.
 */
export function fractionRecul(vmax) {
  const cible = Math.min(RECUL.VITESSE, RECUL.PLAFOND);
  const vm = Math.max(0.05, Number(vmax) || 0.05);
  return Math.min(1, cible / vm);
}

/** Lecture de la case « Recul du tir » (décochée par défaut). Stockage absent ou en erreur = décochée. */
export function lireReculPref(stockage) {
  try { return stockage?.getItem(CLE_RECUL) === '1'; } catch { return false; }
}

export function ecrireReculPref(stockage, on) {
  try { stockage?.setItem(CLE_RECUL, on ? '1' : '0'); return true; } catch { return false; }
}

/**
 * Pourquoi le recul ne part pas (ou null s'il peut partir). `etat` = dernière trame d'état décodée du rover (ou null),
 * `dernierEtatMs` = son instant de réception, `sonarCm` = lecture du sonar (0 = rien vu, 255 = loin).
 * Sans information récente, on refuse par prudence : c'est le cas en mode léger (où le PC ne décode pas l'état complet).
 */
export function raisonRefusRecul({ active, urgence, liaison, etat, dernierEtatMs, maintenant, sonarCm }) {
  if (!active) return 'recul désactivé (case décochée)';
  if (urgence) return "arrêt d'urgence";
  if (!liaison) return 'liaison coupée';
  if (!etat || !(maintenant - dernierEtatMs <= RECUL.INFO_MAX_MS)) return 'pas d’information récente du rover sur les obstacles';
  const flags = etat.flags ?? {};
  const bloquant = FLAGS_BLOQUANTS.find((f) => flags[f]);
  if (bloquant) return `obstacle ou arrêt signalé (${bloquant})`;
  if (!Number.isFinite(sonarCm)) return 'capteur de distance absent';
  if (sonarCm > 0 && sonarCm < RECUL.SONAR_MIN_CM) return 'obstacle proche (sonar)';
  return null;
}

/**
 * Le séquenceur de l'impulsion. `appliquer(y)` reçoit la consigne du pilote (y : avant +, en fraction de la vitesse max ;
 * la valeur est signée) ; `garde()` renvoie une raison d'arrêt ou null, à chaque tick ; `surFin(raison)` est appelé à la fin.
 */
export class Recul {
  constructor({ horloge = () => performance.now(), appliquer, garde = () => null, surFin = () => {} } = {}) {
    this.horloge = horloge;
    this.appliquer = appliquer;
    this.garde = garde;
    this.surFin = surFin;
    this.actif = false;
    this.fraction = 0;
    this._debut = 0;
    this._dernierDebut = -Infinity;
    this._courant = null; // dernière valeur envoyée au pilote (on n'envoie que les changements)
  }

  _regler(y) {
    if (y === this._courant) return;
    this._courant = y;
    this.appliquer(y);
  }

  /**
   * Démarre l'impulsion si la cadence et la garde le permettent. Renvoie { ok, raison }.
   * `fraction` = fractionRecul(vitesse max) ; `t` = instant (ms, par défaut l'horloge).
   */
  demarrer(fraction, t = this.horloge()) {
    if (this.actif) return { ok: false, raison: 'impulsion déjà en cours' };
    if (t - this._dernierDebut < RECUL.CADENCE_MS) return { ok: false, raison: 'un tir toutes les 1,5 s au plus' };
    const raison = this.garde();
    if (raison) return { ok: false, raison };
    this.actif = true;
    this.fraction = Math.min(1, Math.max(0, fraction));
    this._debut = t;
    this._dernierDebut = t;
    this._regler(-this.fraction);
    return { ok: true, raison: null };
  }

  /** À appeler régulièrement pendant l'impulsion (un minuteur de 20 ms suffit) : avance la séquence et relit la garde. */
  tick(t = this.horloge()) {
    if (!this.actif) return;
    const raison = this.garde();
    if (raison) { this.annuler(raison); return; }
    const dt = t - this._debut;
    if (dt < RECUL.ARRIERE_MS) this._regler(-this.fraction);
    else if (dt < RECUL.ARRIERE_MS + RECUL.AVANT_MS) this._regler(this.fraction);
    else this._finir('fin de l’impulsion');
  }

  /** Arrêt immédiat (commande manuelle, arrêt d'urgence, liaison perdue…). */
  annuler(raison = 'annulé') {
    if (!this.actif) return;
    this._finir(raison);
  }

  _finir(raison) {
    this.actif = false;
    this._regler(0);
    this._courant = null;
    this.surFin(raison);
  }
}
