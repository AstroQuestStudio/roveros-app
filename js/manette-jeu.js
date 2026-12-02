// manette-jeu.js — pilotage à la manette de jeu du PC (Xbox, PlayStation, 8BitDo… : tout ce que le navigateur reconnaît, API Gamepad).
//
//   stick gauche : avancer / reculer / côté (translation Mecanum)      stick droit (gauche-droite) : rotation
//   gâchette droite : « boost » progressif (jusqu'à 100 % de la vitesse choisie)   gâchette gauche : « précision » (réduit à 35 %)
//   A : STOP   LB / RB : cran de vitesse − / +   Y : bouclier (sécurités)   X : vidéo
//
// Les trois axes se SUPERPOSENT (avancer en tournant, glisser en diagonale) : c'est la force des roues Mecanum.

const ZONE_MORTE = 0.12;

/** Zone morte circulaire + courbe douce (précision au centre, pleine course au bout). */
export function adoucir(v, zone = ZONE_MORTE) {
  const a = Math.abs(v);
  if (a <= zone) return 0;
  const n = (a - zone) / (1 - zone); // 0..1 hors zone morte
  return Math.sign(v) * Math.min(1, n ** 1.5);
}

/** (x, y) d'un stick : zone morte sur le MODULE (pas par axe : sinon la diagonale « colle » aux axes). */
export function stick(x, y, zone = ZONE_MORTE) {
  const m = Math.hypot(x, y);
  if (m <= zone) return { x: 0, y: 0 };
  const k = adoucir(m, zone) / m;
  return { x: x * k, y: y * k };
}

/** Facteur de vitesse donné par les gâchettes : droite = jusqu'à 100 %, gauche = précision (35 %). Au repos : 70 %. */
export function facteurGachettes(gauche, droite) {
  const base = 0.7 + 0.3 * droite;
  return base * (1 - 0.65 * gauche);
}

/** Commande {x, y, w} (−1…1) d'après l'état d'une manette : { axes: [...], boutons: [{value, pressed}] }. */
export function commandeDepuis(pad) {
  const ax = pad.axes ?? [];
  const bt = pad.buttons ?? [];
  const g = stick(ax[0] ?? 0, ax[1] ?? 0);
  const w = adoucir(ax[2] ?? 0);
  const f = facteurGachettes(bt[6]?.value ?? 0, bt[7]?.value ?? 0);
  return { x: g.x * f, y: -g.y * f, w: w * f }; // l'axe Y du stick est négatif vers l'avant
}

const BOUTONS = { 0: 'stop', 4: 'cran-', 5: 'cran+', 3: 'securites', 2: 'video' };

export class ManetteJeu {
  /**
   * @param {(x:number, y:number, w:number, actif:boolean) => void} surCommande  à chaque changement de commande
   * @param {(nom:string) => void} surBouton  « stop » | « cran- » | « cran+ » | « securites » | « video » (une fois par appui)
   */
  constructor(surCommande, surBouton) {
    this.surCommande = surCommande;
    this.surBouton = surBouton;
    this.derniere = { x: 0, y: 0, w: 0 };
    this.appuyes = new Set();
    this.indice = null;
    this._minuterie = null;
    if (typeof window !== 'undefined' && 'getGamepads' in navigator) {
      window.addEventListener('gamepadconnected', (ev) => { this.indice = ev.gamepad.index; this._demarrer(); });
      window.addEventListener('gamepaddisconnected', (ev) => { if (ev.gamepad.index === this.indice) this._perdue(); });
      if ([...navigator.getGamepads()].some(Boolean)) { this.indice = [...navigator.getGamepads()].findIndex(Boolean); this._demarrer(); }
    }
  }

  get connectee() { return this.indice !== null; }

  _demarrer() {
    clearInterval(this._minuterie);
    this._minuterie = setInterval(() => this._lire(), 16);
  }

  _perdue() {
    // manette débranchée en pleine marche : STOP tout de suite
    clearInterval(this._minuterie);
    this._minuterie = null;
    this.indice = null;
    this.derniere = { x: 0, y: 0, w: 0 };
    this.surCommande(0, 0, 0, false);
    this.surBouton('stop');
  }

  _lire() {
    const pad = navigator.getGamepads()[this.indice];
    if (!pad) { this._perdue(); return; }
    this.traiter(pad);
  }

  /** Une lecture de la manette (séparée pour les tests). */
  traiter(pad) {
    const c = commandeDepuis(pad);
    const d = this.derniere;
    if (Math.abs(c.x - d.x) > 0.01 || Math.abs(c.y - d.y) > 0.01 || Math.abs(c.w - d.w) > 0.01 || (c.x === 0 && c.y === 0 && c.w === 0 && (d.x || d.y || d.w))) {
      this.derniere = c;
      this.surCommande(c.x, c.y, c.w, c.x !== 0 || c.y !== 0 || c.w !== 0);
    }
    (pad.buttons ?? []).forEach((b, i) => {
      const nom = BOUTONS[i];
      if (!nom) return;
      if (b.pressed && !this.appuyes.has(i)) { this.appuyes.add(i); this.surBouton(nom); }
      else if (!b.pressed) this.appuyes.delete(i);
    });
  }
}
