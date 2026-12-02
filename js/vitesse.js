// vitesse.js — le réglage de vitesse « voiture radiocommandée » : lent / normal / rapide / max.
// Le choix est une vitesse maximale en m/s ; la rotation maximale (rad/s) suit en proportion.

export const VITESSE_MIN = 0.15; // m/s
export const VITESSE_MAX = 1.2; // m/s (le rover accepte de 0,05 à 1,2) ; au-dessus de 1,0 : cran « turbo », moteurs à pleine puissance
export const VITESSE_NORMALE_MAX = 1.0; // la plage « normale » (la rotation suit jusqu'à ROTATION_MAX ici)
export const PWM_TURBO = 3600;
export const ROTATION_MIN = 1.5; // rad/s pour la vitesse minimale
export const ROTATION_MAX = 4.0; // rad/s pour la vitesse maximale
export const CRANS = { lent: 0.15, normal: 0.4, rapide: 0.7, max: 1.0, turbo: 1.2 };

export const limiterVitesse = (v) => Math.round(Math.min(VITESSE_MAX, Math.max(VITESSE_MIN, Number(v) || 0)) * 100) / 100;

/** Rotation maximale (rad/s) associée à une vitesse maximale (m/s), à 0,1 près. */
export function rotationPour(v) {
  const vit = limiterVitesse(v);
  if (vit > VITESSE_NORMALE_MAX) return 4.5; // turbo
  const t = (vit - VITESSE_MIN) / (VITESSE_NORMALE_MAX - VITESSE_MIN);
  return Math.round((ROTATION_MIN + t * (ROTATION_MAX - ROTATION_MIN)) * 10) / 10;
}

/**
 * Les commandes texte à envoyer pour appliquer une vitesse choisie.
 * `vitesse 100` : c'est le paramètre v_max qui décide ; `v_rapide` (vitesse autorisée quand la voie est libre)
 * est réglé à la même valeur, sinon le rover dépasserait le choix.
 */
export function commandesVitesse(v) {
  const vit = limiterVitesse(v);
  const cmd = ['vitesse 100', `param v_max ${vit}`, `param v_rapide ${vit}`, `param w_max ${rotationPour(vit)}`];
  // Dans une direction que la tête du sonar ne regarde pas (souvent l'avant, juste après un virage), le rover plafonne à
  // `v_aveugle_man` (0,35 m/s) même à la manette : sans ceci, aucun cran au-dessus de 0,4 m/s n'était atteint.
  // Le pilote regarde (vidéo, carte) et les sécurités du sonar restent actives. Réglage borné à 1 m/s par le rover.
  if (vit > 0.35) cmd.push(`param v_aveugle_man ${Math.min(vit, 1)}`);
  return cmd;
}
