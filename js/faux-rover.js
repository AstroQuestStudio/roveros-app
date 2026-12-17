// faux-rover.js — un rover simulé, tout en JavaScript, qui parle le MÊME protocole que le vrai.
//
// Il sert à la démonstration : la page marche sans rover. Il n'utilise ni minuterie ni page web :
// on appelle `pas(dt)` à intervalles réguliers et il produit des trames par la fonction `sortie`.
// On lui envoie des ordres avec `recevoir(trame)`.
//
// Ce qui est simulé :
//   - un rover à roues Mecanum (il peut aller sur le côté) : cinématique holonome avec accélération limitée ;
//   - une pièce avec murs et obstacles (segments et cercles), dont le rover ne connaît rien au départ ;
//   - un sonar sur une tête qui balaie, et une carte d'occupation qui se remplit avec ses échos ;
//   - des comportements simples : chien, explorer, base, carre, glisse, danse, mur, slalom, calibrer ;
//   - la sécurité : arrêt d'urgence, chien de garde de 0,4 s, arrêt devant un obstacle.
//
// Repère : x à droite, y vers l'avant, cap en radians dans le sens horaire (0 = vers +y).
// Les distances sont en mètres dans le simulateur, et converties en millimètres dans les trames.

import {
  assemblerDrapeaux, decoderOrdre, encoderCarte, encoderChemin, encoderEtat, encoderPoints, encoderOrigine,
  encoderPong, encoderEchoRetour, encoderTexteRover, encoderMajRetour, TAILLE_CARTE, CASE_INCONNUE, CASE_LIBRE, CASE_OCCUPEE,
} from './protocole.js';
import { RAYON_CIRCONSCRIT, LARGEUR_ROVER, positionSonar } from './gabarit.js';
import {
  ETATS_MAJ, ERREURS_IMAGE, crc32, lireEnteteMaj, TAILLE_ENTETE_MAJ,
} from './maj.js';

export const MODES = ['manuel', 'chien', 'explorer', 'base', 'carre', 'glisse', 'danse', 'mur', 'slalom', 'calibrer', 'patrouille', 'arret', 'competition'];
// rust100/src/systeme.rs:446
export const MODES_RUST = ['manuel', 'aller', 'course', 'explorer', 'base', 'patrouille', 'chien', 'calibrer', 'autotest', 'demo', 'competition'];
export const MODES_RUST_ANCIEN = ['manuel'];
export const MODES_MICROPYTHON = ['manuel', 'base', 'autotest', 'calibrer', 'chien', 'danse', 'explorer', 'glisse', 'aller', 'slalom', 'mur', 'carre', 'patrouille', 'course', 'competition'];

const CELLULE = 0.06; // taille d'une case de la carte, en mètres (la carte couvre ±1,92 m)
const RAYON = RAYON_CIRCONSCRIT; // cercle qui entoure le châssis réel (25 × 20 cm : voir gabarit.js)
const SONAR_MAX = 2.55;
const W_MAX = 2.4; // rad/s
const PAS = 0.05; // un pas de simulation = 50 ms (20 Hz)

const limiter = (v, a, b) => Math.min(b, Math.max(a, v));
const degres = (rad) => (rad * 180) / Math.PI;
const radians = (deg) => (deg * Math.PI) / 180;
/** Ramène un angle dans ]−π, π]. */
const enrouler = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a <= -Math.PI) a += 2 * Math.PI; return a; };

// ---------- Le monde : segments (murs) et cercles (piliers) ----------

/** Une boîte (rectangle tourné) sous forme de 4 segments. */
function boite(cx, cy, l, h, angle = 0) {
  const c = Math.cos(angle); const s = Math.sin(angle);
  const coins = [[-l / 2, -h / 2], [l / 2, -h / 2], [l / 2, h / 2], [-l / 2, h / 2]]
    .map(([px, py]) => [cx + px * c - py * s, cy + px * s + py * c]);
  return coins.map((p, i) => { const q = coins[(i + 1) % 4]; return { ax: p[0], ay: p[1], bx: q[0], by: q[1] }; });
}

function creerMonde() {
  return {
    segments: [
      ...boite(0, 0.15, 3.4, 3.3, 0), // les quatre murs de la pièce
      ...boite(0.9, 0.8, 0.5, 0.4, 0), // une caisse
      ...boite(-0.7, -0.7, 0.7, 0.2, 0.35), // une planche en biais
      { ax: 0.5, ay: -1.5, bx: 0.5, by: -0.7 }, // une cloison
    ],
    cercles: [{ x: -0.8, y: 0.9, r: 0.15 }], // un pilier
    // Parcours de la « cible » que le comportement chien suit (un promeneur imaginaire).
    ronde: [{ x: -1.3, y: -0.1 }, { x: 0.2, y: 0.2 }, { x: 0.2, y: 1.3 }, { x: -1.3, y: 1.4 }],
  };
}

/** Un couloir de 12 m (1,4 m de large) avec une caisse et un pilier : pour essayer la carte sans limite. */
function creerCouloir() {
  const y0 = -0.5; const y1 = 11.5; const l = 0.7;
  return {
    segments: [
      { ax: -l, ay: y0, bx: -l, by: y1 }, { ax: l, ay: y0, bx: l, by: y1 },
      { ax: -l, ay: y1, bx: l, by: y1 }, { ax: -l, ay: y0, bx: l, by: y0 },
      ...boite(-0.55, 4.2, 0.3, 0.5, 0), // une caisse contre le mur gauche
      ...boite(0.5, 8.5, 0.4, 0.3, 0), // une saillie contre le mur droit
    ],
    cercles: [{ x: 0.45, y: 6.4, r: 0.12 }], // un pilier contre le mur droit
    ronde: [{ x: 0, y: 1.5 }, { x: 0, y: 3 }, { x: 0, y: 6 }, { x: 0, y: 9 }],
  };
}

/** Distance du premier obstacle le long d'un rayon (ox, oy) -> (dx, dy) unitaire. Infinity si rien. */
function lancer(monde, ox, oy, dx, dy) {
  let meilleur = Infinity;
  for (const s of monde.segments) {
    const ex = s.bx - s.ax; const ey = s.by - s.ay;
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) continue;
    const px = s.ax - ox; const py = s.ay - oy;
    const t = (px * ey - py * ex) / den;
    const u = (px * dy - py * dx) / den;
    if (t >= 0 && u >= 0 && u <= 1 && t < meilleur) meilleur = t;
  }
  for (const c of monde.cercles) {
    const fx = ox - c.x; const fy = oy - c.y;
    const b = fx * dx + fy * dy;
    const k = fx * fx + fy * fy - c.r * c.r;
    const disc = b * b - k;
    if (disc < 0) continue;
    const t = -b - Math.sqrt(disc);
    if (t >= 0 && t < meilleur) meilleur = t;
  }
  return meilleur;
}

/** Distance d'un point au plus proche obstacle (pour les collisions). */
function distanceObstacle(monde, x, y) {
  let m = Infinity;
  for (const s of monde.segments) {
    const ex = s.bx - s.ax; const ey = s.by - s.ay;
    const t = limiter(((x - s.ax) * ex + (y - s.ay) * ey) / (ex * ex + ey * ey), 0, 1);
    m = Math.min(m, Math.hypot(x - (s.ax + t * ex), y - (s.ay + t * ey)));
  }
  for (const c of monde.cercles) m = Math.min(m, Math.hypot(x - c.x, y - c.y) - c.r);
  return m;
}

// ---------- Cases de la carte ----------

const dansCarte = (c, l) => c >= 0 && c < TAILLE_CARTE && l >= 0 && l < TAILLE_CARTE;

// Cases à gonfler autour des obstacles pour que le châssis passe : disque de 3 cases (0,18 m).
const DISQUE = [];
for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) if (dx * dx + dy * dy <= 9.5) DISQUE.push([dx, dy]);

const DEFAUTS = {
  v_max: [0.5, 0.05, 1.2], // m/s : vitesse maximale à la manette
  v_rapide: [0.5, 0.05, 1.2], // m/s : vitesse que le rover s'autorise quand le sonar voit la voie libre
  w_max: [2.4, 0.5, 5.0], // rad/s : rotation maximale
  vue_large: [0, 0, 600], // s : toutes les N secondes la tête balaie large à la manette (0 = jamais)
  v_aveugle_man: [0.35, 0.05, 1.0], // m/s : vitesse maximale dans une direction que la tête ne regarde pas
  tpm: [14000, 1000, 30000], // impulsions de l'encodeur par mètre : étalonnage de la distance (reglage tpm)
  accel: [1.5, 0.3, 4.0],
  dist_arret: [0.06, 0.02, 0.4],
  dist_suivi: [0.5, 0.25, 1.5],
  gain_cap: [2.5, 0.5, 6.0],
  vitesse_tete: [90, 30, 240],
  reflexe: [1, 0, 1], // 1 = le rover ralentit et s'arrête devant ce que voit le sonar
  carte_on: [1, 0, 1], // 1 = la carte sert à ralentir près d'un obstacle
};

/**
 * Déroulé simulé de la mission de compétition (démo) : lignes « mission … » datées en secondes depuis le départ.
 * Mêmes lignes que le vrai rover. Rotation : a > 0 = à gauche (convention de la démo). Environ 41 s avec les défauts.
 */
export function planifierMission({ d1 = 3, attente = 10.4, dist1 = 0.3, dist2 = 0.1, vitesse = 0.3 } = {}) {
  const ev = [];
  const f = (x) => x.toFixed(2);
  let t = 0;
  const e = (texte, quand = t) => ev.push({ t: quand, texte });
  const etape = (nom, extra = '') => e(`mission etape ${nom} t=${f(t)}${extra}`);
  // Balayage de −60° à +60° par pas de 10° toutes les 0,3 s ; un mur frontal de largeur « demi » degrés.
  const balayer = (nomObstacle, distance, demi) => {
    const t0 = t;
    let repere = false;
    for (let k = 0; k < 13; k++) {
      const a = -60 + 10 * k;
      const d = Math.abs(a) <= demi ? distance : 0;
      const quand = t0 + 0.3 * k;
      e(`mission sonar a=${a} d=${f(d)}`, quand);
      if (d > 0 && !repere) {
        repere = true;
        e(`mission etape ${nomObstacle} t=${f(quand)} d=${f(d)}`, quand);
      }
    }
    t = t0 + 3.9;
  };
  const v = vitesse > 0 ? vitesse : 0.3;
  etape('depart');
  t += 0.5; etape('ligne_droite');
  t += d1 / v; e(`mission mesure ligne d=${f(d1 + 0.01)} lat=0.01 cap=0.4`);
  etape('immobile');
  t += attente; e(`mission mesure immobile duree=${f(attente)} derive=0.01`);
  etape('rotation');
  t += 3; e('mission mesure rotation a=90.4');
  etape('recherche1'); balayer('obstacle1', 0.92, 20);
  etape('arret1'); t += 2.5;
  etape('arret1_ok', ` d=${f(dist1)}`);
  t += 0.5; etape('demi_tour');
  t += 4; e('mission mesure demi_tour a=180.3');
  etape('recherche2'); balayer('obstacle2', 0.55, 25);
  etape('arret2'); t += 2;
  etape('arret2_ok', ` d=${f(dist2)}`);
  t += 0.3; etape('final');
  t += 0.2; e(`mission fin t=${f(t)} ok`);
  ev.sort((p, q) => p.t - q.t); // tri stable : l'ordre d'écriture est conservé à égalité
  return { ev, duree: t };
}

export class FauxRover {
  /**
   * @param {object} options
   *   sortie(trame)       reçoit chaque trame envoyée au téléphone
   *   planifier(fn, ms)   exécute fn après ms (pour simuler le délai du PONG) ; par défaut, tout de suite
   *   alea()              générateur de nombres entre 0 et 1 (Math.random par défaut)
   */
  constructor({
    sortie, planifier = (fn) => fn(), alea = Math.random, fenetre = false, monde = 'salle', firmware = 'demo',
    surRedemarrage = null, raz = 'tension', simulerRetourArriere = false,
  } = {}) {
    this.sortie = sortie;
    this.planifier = planifier;
    this.alea = alea;
    this.rustAncien = firmware === 'rust-ancien';
    this.firmware = this.rustAncien ? 'rust' : firmware;
    this.surRedemarrage = surRedemarrage;
    this.simulerRetourArriere = simulerRetourArriere;
    this.nomOrigine = this.firmware === 'rust' ? 'LODILABIDON' : this.firmware === 'micropython' ? 'Rover-4538' : 'Rover-DEMO';
    this.nom = this.nomOrigine;
    this.version = this.firmware === 'rust' ? 'rust100-0.1' : this.firmware === 'micropython' ? '0.1.1' : 'demo-1.0';
    this.modes = this.rustAncien
      ? [...MODES_RUST_ANCIEN]
      : this.firmware === 'rust'
        ? [...MODES_RUST]
        : this.firmware === 'micropython'
          ? [...MODES_MICROPYTHON]
          : [...MODES];
    this.params = {};
    for (const [nom, [v, min, max]] of Object.entries(DEFAUTS)) this.params[nom] = { v, min, max };
    this._paramsModifies = false;
    // Carte sans limite : avec `fenetre`, la grille de 64 × 64 suit le rover (origine annoncée par la trame ORIGINE,
    // positions envoyées relatives au centre de la fenêtre, carte « par différences »). Sans, c'est un rover non mis à jour.
    this.fenetre = fenetre;
    this.ox = -TAILLE_CARTE / 2; this.oy = -TAILLE_CARTE / 2; this.versionOrigine = 0;
    this.envoye = new Uint8Array(TAILLE_CARTE * TAILLE_CARTE); // ce que le téléphone a déjà reçu de la fenêtre
    this.aRenvoyer = new Set(); // lignes à renvoyer quoi qu'il arrive (connexion, raz, glissement)
    this.ligneFond = 0;
    this.monde = monde === 'couloir' ? creerCouloir() : creerMonde();
    this.t = 0; // temps simulé, secondes
    this.x = 0; this.y = 0; this.cap = 0;
    this.vxb = 0; this.vyb = 0; this.w = 0; // vitesses réelles dans le repère du rover
    this.mode = 'manuel';
    this.etat = {}; // mémoire propre au comportement en cours
    this.chemin = []; this.cheminEnvoye = '';
    this.but = null;
    this.urgence = false;
    this.manette = { vx: 0, vy: 0, w: 0, monde: false, t: -10 };
    this.vitessePct = 100;
    this.radar = 'auto';
    this.tete = 0; this.sensTete = 1;
    this.dernierEcho = 0; // cm
    this.carte = new Uint8Array(TAILLE_CARTE * TAILLE_CARTE);
    this.tension = 8.1;
    this.echos = [];
    this.flagsMemo = {};
    this.tArrive = -10;
    this.tBloque = 0; this.tObstacle = 0;
    this.cible = null; this.idxRonde = 0;
    this.ligneCarte = 0;
    this.cpt = { etat: 0, points: 0, carte: 0 };
    this.garde = false;
    this.tReplan = 0;
    this.cibleVue = false;
    this.veilleS = 0; // délai avant la semi-veille, en secondes (0 = jamais)
    this.veille = false;
    this.tOrdre = 0; // heure du dernier ordre reçu
    this.plafond = -1;
    this.frein = 0;
    this.aLim = 1.5;
    this.cycles = 0;
    this.zoneM = 0;
    this.verdictAutotest = [];
    // État matériel, bus et mise à jour sans fil pour Rust complet (rust100/src/maj.rs, acquisition.rs, liaison/diagnostic.rs)
    this.carteCible = 'PicoW-R100-AB';
    this.majInfo = { etat: 0, taille: 590728, crc: 0x1234abcd, raz: String(raz || 'tension'), marcheS: null };
    this.majSession = { etat: 'absent', taille: 0, crc: 0, attendu: 0, tampon: null, ecarts: 0 };
    this.busDiag = [
      { abrt: 0, lig: '11', tentatives: 0, reprises: 0, echeances: 0, actifs: 0 },
      { abrt: 0, lig: '11', tentatives: 0, reprises: 0, echeances: 0, actifs: 0 },
    ];
    this.liaisonDiag = {
      recus: [0, 0, 0, 0, 0, 0, 0, 0, 0], // m, s, u, a, t, p, e, maj, autre
      pertes: 0, rxerr: 0, txpleins: 0, file: 0, ecartMs: 0, ordreUs: 0, silence: 0,
      conn: 1, deconn: 0, raison: 0, intUs: 15000, lat: 0, supMs: 4000, mtu: 247,
      veille: 0, pris: 0, paramFile: 0, paramMaj: 0, paramInit: 0, paramRep: 0,
    };
    this.journalEmbarque = this.firmware === 'rust' && !this.rustAncien
      ? [
        { tMs: 250, nom: 'boot', valeurs: `raz=${this.majInfo.raz}` },
        { tMs: 1200, nom: 'imu', valeurs: 'biais=-51.0 ok=1' },
      ]
      : [];
    this.journalPerdus = 0;
  }

  // ===== Fenêtre de carte =====

  caseX(v) { return Math.floor(v / CELLULE) - this.ox; }
  caseY(v) { return Math.floor(v / CELLULE) - this.oy; }
  centreX(c) { return (c + this.ox + 0.5) * CELLULE; }
  centreY(l) { return (l + this.oy + 0.5) * CELLULE; }
  /** Centre de la fenêtre (m, repère du monde) : les positions envoyées sont relatives à ce point. */
  centreFenetre() { return { x: (this.ox + TAILLE_CARTE / 2) * CELLULE, y: (this.oy + TAILLE_CARTE / 2) * CELLULE }; }

  /** Quand le rover approche du bord (moins de 20 cases), la fenêtre glisse de 16 cases vers ce bord. */
  recentrerFenetre() {
    if (!this.fenetre) return;
    const N = TAILLE_CARTE;
    const c = this.caseX(this.x); const l = this.caseY(this.y);
    const dx = c < 20 ? -16 : c > N - 21 ? 16 : 0;
    const dy = l < 20 ? -16 : l > N - 21 ? 16 : 0;
    if (!dx && !dy) return;
    const neuve = new Uint8Array(N * N);
    for (let ln = 0; ln < N; ln++) {
      for (let cn = 0; cn < N; cn++) {
        const co = cn + dx; const lo = ln + dy; // la case de l'ancienne fenêtre qui se retrouve ici
        if (co >= 0 && co < N && lo >= 0 && lo < N) neuve[ln * N + cn] = this.carte[lo * N + co];
      }
    }
    this.carte = neuve; // ce qui sort de la fenêtre est oublié par le rover ; la bande découverte est « inconnue »
    this.ox += dx; this.oy += dy;
    this.versionOrigine = (this.versionOrigine + 1) & 0xff;
    this.envoyerOrigine();
    this.renvoyerTout(); // après un glissement, le cœur renvoie toute la carte
    this.cheminEnvoye = ''; this.envoyerChemin();
  }

  envoyerOrigine() {
    if (this.fenetre) this.sortie(encoderOrigine({ ox: this.ox, oy: this.oy, version: this.versionOrigine, cellule: Math.round(CELLULE * 1000) }));
  }

  renvoyerTout() { for (let i = 0; i < TAILLE_CARTE; i++) this.aRenvoyer.add(i); }

  // ===== Entrées : ordres du téléphone =====

  /** Reçoit une trame du téléphone (Uint8Array) et agit. Ne lève jamais d'exception. */
  recevoir(trame) {
    let ordre = null;
    try { ordre = decoderOrdre(trame); } catch { /* trame illisible : ignorée */ }
    if (!ordre) return;
    const idxRecu = { manette: 0, stop: 1, urgence: 2, aller: 3, texte: 4, ping: 5, echo: 6, maj_debut: 7, maj_bloc: 7, maj_fin: 7, maj_installer: 7 }[ordre.type] ?? 8;
    this.liaisonDiag.recus[idxRecu]++;
    switch (ordre.type) {
      case 'ping': this.planifier(() => this.sortie(encoderPong(ordre.n)), 15 + this.alea() * 25); return;
      case 'echo':
        if (this.firmware === 'rust') this.planifier(() => this.sortie(encoderEchoRetour(ordre.donnees)), 10 + this.alea() * 15);
        return;
      case 'urgence':
        this.urgence = ordre.actif;
        if (ordre.actif) this.annuler();
        return;
      case 'stop': this.annuler(); return;
      case 'maj_debut':
      case 'maj_bloc':
      case 'maj_fin':
      case 'maj_installer':
        this._traiterMaj(ordre);
        return;
      default: break;
    }
    if (this.urgence) { this.err("arrêt d'urgence actif : ordre refusé"); return; }
    this.tOrdre = this.t;
    if (this.veille) { this.veille = false; this.evt('réveil'); }
    switch (ordre.type) {
      case 'manette':
        if (this.mode !== 'manuel' || this.but) this.annuler();
        this.manette = { vx: ordre.vx, vy: ordre.vy, w: ordre.w, monde: ordre.monde, t: this.t };
        this.garde = false;
        break;
      case 'aller': {
        if (this.firmware === 'rust') {
          // rust100/src/systeme.rs:605-609 : Recu::Aller renvoie « err mode indisponible »
          this.err('mode indisponible');
          break;
        }
        const c = this.fenetre ? this.centreFenetre() : { x: 0, y: 0 }; // ALLER est relatif au centre de la fenêtre
        this.allerA(c.x + ordre.x / 1000, c.y + ordre.y / 1000);
        break;
      }
      case 'texte': this.commande(ordre.texte); break;
      default: break;
    }
  }

  _enMouvementPhysique() {
    return this.mode !== 'manuel' || Math.hypot(this.vxb, this.vyb) > 0.02 || Math.abs(this.w) > 0.05;
  }

  _noterJournal(nom, valeurs) {
    if (this.firmware !== 'rust' || this.rustAncien) return;
    if (this.journalEmbarque.length >= 160) {
      this.journalEmbarque.shift();
      this.journalPerdus++;
    }
    this.journalEmbarque.push({ tMs: Math.round(this.t * 1000), nom, valeurs });
  }

  _traiterMaj(ordre) {
    if (this.rustAncien || this.firmware === 'demo') {
      this.sortie(encoderMajRetour(ETATS_MAJ.E_ABSENT, 0));
      this.err('mise à jour sans fil : indisponible');
      return;
    }
    const enMvt = this._enMouvementPhysique();
    if (!enMvt && (ordre.type === 'maj_debut' || ordre.type === 'maj_installer')) {
      this.annuler();
    }
    const s = this.majSession;
    if (ordre.type === 'maj_debut') {
      if (s.etat === 'installe') { this.sortie(encoderMajRetour(ETATS_MAJ.INSTALLE, s.taille)); return; }
      if (s.etat === 'pret' && ordre.taille === s.taille && ordre.crc === s.crc) {
        this.sortie(encoderMajRetour(ETATS_MAJ.PRET, s.taille));
        return;
      }
      if (enMvt) {
        this.sortie(encoderMajRetour(ETATS_MAJ.E_IMAGE, 8)); // ERR_MOUVEMENT
        this.err('mise à jour : rover en mouvement');
        return;
      }
      const maxPaquet = TAILLE_ENTETE_MAJ + 960 * 1024;
      if (ordre.taille < TAILLE_ENTETE_MAJ + (this.firmware === 'rust' ? 512 : 65) || ordre.taille > maxPaquet) {
        this.majSession = { etat: 'absent', taille: 0, crc: 0, attendu: 0, tampon: null, ecarts: 0 };
        this.sortie(encoderMajRetour(ETATS_MAJ.E_TAILLE, maxPaquet));
        return;
      }
      if (!(s.etat === 'reception' && s.taille === ordre.taille && s.crc === ordre.crc)) {
        this.majSession = {
          etat: 'reception',
          taille: ordre.taille,
          crc: ordre.crc,
          attendu: 0,
          tampon: new Uint8Array(ordre.taille),
          ecarts: 0,
        };
      }
      this.sortie(encoderMajRetour(ETATS_MAJ.RECEPTION, this.majSession.attendu));
      return;
    }
    if (ordre.type === 'maj_bloc') {
      if (s.etat !== 'reception') return;
      if (ordre.position !== s.attendu) {
        s.ecarts++;
        if (s.ecarts % 16 === 1) this.sortie(encoderMajRetour(ETATS_MAJ.DESORDRE, s.attendu));
        return;
      }
      s.ecarts = 0;
      const fin = s.attendu + ordre.donnees.length;
      if (fin > s.taille) {
        this.majSession = { etat: 'absent', taille: 0, crc: 0, attendu: 0, tampon: null, ecarts: 0 };
        this.sortie(encoderMajRetour(ETATS_MAJ.E_TAILLE, s.taille));
        return;
      }
      const avantSecteur = Math.floor(Math.max(0, s.attendu - TAILLE_ENTETE_MAJ) / 4096);
      s.tampon.set(ordre.donnees, s.attendu);
      s.attendu = fin;
      if (s.attendu >= TAILLE_ENTETE_MAJ) {
        // Vérification immédiate dès réception des 64 octets d'en-tête (rust100/liaison/src/maj.rs:345-360)
        try {
          if (s.attendu - ordre.donnees.length < TAILLE_ENTETE_MAJ) {
            const enteteSeul = s.tampon.subarray(0, TAILLE_ENTETE_MAJ);
            const vue = new DataView(enteteSeul.buffer, enteteSeul.byteOffset, 64);
            if (vue.getUint32(0, true) !== 0x4A4D5652) throw 1;
            const ver = vue.getUint32(4, true);
            if ((this.firmware === 'rust' && ver !== 2) || (this.firmware === 'micropython' && ver !== 1)) throw 2;
            if (crc32(enteteSeul.subarray(0, 48)) !== vue.getUint32(48, true)) throw 3;
            const carteChamp = enteteSeul.subarray(24, 48);
            const nul = carteChamp.indexOf(0);
            const carte = new TextDecoder().decode(nul >= 0 ? carteChamp.subarray(0, nul) : carteChamp);
            const attendue = this.firmware === 'rust' ? this.carteCible : 'Raspberry Pi Pico W';
            if (carte !== attendue) throw 4;
          }
        } catch (code) {
          const c = typeof code === 'number' ? code : 1;
          this.majSession = { etat: 'absent', taille: 0, crc: 0, attendu: 0, tampon: null, ecarts: 0 };
          this.sortie(encoderMajRetour(ETATS_MAJ.E_IMAGE, c));
          return;
        }
      }
      const apresSecteur = Math.floor(Math.max(0, s.attendu - TAILLE_ENTETE_MAJ) / 4096);
      if (apresSecteur > avantSecteur || s.attendu === s.taille) {
        this.sortie(encoderMajRetour(ETATS_MAJ.RECEPTION, s.attendu));
      }
      return;
    }
    if (ordre.type === 'maj_fin') {
      if (s.etat === 'pret') { this.sortie(encoderMajRetour(ETATS_MAJ.PRET, s.taille)); return; }
      if (s.etat !== 'reception') { this.sortie(encoderMajRetour(ETATS_MAJ.E_ABSENT, 0)); return; }
      if (s.attendu !== s.taille) { this.sortie(encoderMajRetour(ETATS_MAJ.RECEPTION, s.attendu)); return; }
      if (crc32(s.tampon) !== s.crc) {
        this.majSession = { etat: 'absent', taille: 0, crc: 0, attendu: 0, tampon: null, ecarts: 0 };
        this.sortie(encoderMajRetour(ETATS_MAJ.E_CRC, 0));
        return;
      }
      try {
        lireEnteteMaj(s.tampon);
      } catch {
        this.majSession = { etat: 'absent', taille: 0, crc: 0, attendu: 0, tampon: null, ecarts: 0 };
        this.sortie(encoderMajRetour(ETATS_MAJ.E_IMAGE, 6));
        return;
      }
      s.etat = 'pret';
      this.sortie(encoderMajRetour(ETATS_MAJ.PRET, s.taille));
      return;
    }
    if (ordre.type === 'maj_installer') {
      if (s.etat !== 'pret' || ordre.crc !== s.crc) {
        this.sortie(encoderMajRetour(ETATS_MAJ.E_ABSENT, 0));
        return;
      }
      if (enMvt) {
        this.sortie(encoderMajRetour(ETATS_MAJ.E_IMAGE, 8));
        this.err('mise à jour : rover en mouvement');
        return;
      }
      const h = lireEnteteMaj(s.tampon);
      s.etat = 'installe';
      this.sortie(encoderMajRetour(ETATS_MAJ.INSTALLE, s.taille));
      this.evt('mise à jour : installation, redémarrage');
      this.planifier(() => this.surRedemarrage?.({ pourMaj: true, entete: h }), 40);
    }
  }

  commande(texte) {
    const [mot, ...args] = texte.split(/\s+/);
    switch (mot) {
      case 'mode': this.lancerMode(args[0], args.slice(1)); break;
      case 'param': {
        const p = this.params[args[0]]; const v = Number(args[1]);
        if (!p || !Number.isFinite(v)) { this.err(`paramètre inconnu ou valeur invalide : ${args.join(' ')}`); break; }
        const borne = limiter(v, p.min, p.max);
        if (borne !== p.v) this._paramsModifies = true;
        p.v = borne;
        this.evt(`${args[0]} = ${p.v}`);
        this.ligneP(args[0]);
        break;
      }
      case 'params':
        if (args[0] === 'sauver') {
          if (this.firmware !== 'rust') { this.err('commande inconnue : params sauver'); break; }
          if (Math.hypot(this.vxb, this.vyb) > 0.02 || Math.abs(this.w) > 0.05) {
            this.err('params : rover en mouvement');
          } else if (this._paramsModifies) {
            this._paramsModifies = false;
            this.evt('paramètres enregistrés');
          } else {
            this.evt('paramètres inchangés');
          }
          break;
        }
        if (args[0] === 'usine') {
          if (this.firmware !== 'rust') { this.err('commande inconnue : params usine'); break; }
          for (const [nom, [v, min, max]] of Object.entries(DEFAUTS)) this.params[nom] = { v, min, max };
          this._paramsModifies = false;
          this.evt("paramètres d'usine restaurés");
          Object.keys(this.params).forEach((n) => this.ligneP(n));
          break;
        }
        if (args.length === 0) Object.keys(this.params).forEach((n) => this.ligneP(n));
        else this.err(`commande params inconnue : ${args.join(' ')}`);
        break;
      case 'nom': {
        if (this.firmware !== 'rust' && this.firmware !== 'micropython') { this.err('commande inconnue : nom'); break; }
        if (args.length !== 1) { this.err('nom : un seul nom attendu'); break; }
        if (this.firmware === 'rust' && this._enMouvementPhysique()) { this.err('nom : rover en mouvement'); break; }
        if (args[0] === '-') {
          this.nom = this.nomOrigine;
          // rust100/src/systeme.rs:278 ; rover/roveros/systeme.py:228
          this.evt("nom d'origine au prochain démarrage");
        } else if (/^[\x21-\x7e]{1,20}$/.test(args[0])) {
          this.nom = args[0];
          // rust100/src/systeme.rs:288
          this.evt(`nom enregistré : ${this.nom} (au prochain démarrage)`);
        } else {
          this.err('nom : invalide (20 caractères ASCII maximum)');
        }
        break;
      }
      case 'maj':
        if (this.firmware === 'rust' && this.rustAncien) {
          this.err('mise à jour sans fil : indisponible');
        } else if (this.firmware === 'rust' || this.firmware === 'micropython') {
          // rust100/src/systeme.rs:844 ; rover/roveros/systeme.py:316
          const crcHex = (this.majInfo.crc >>> 0).toString(16).padStart(8, '0');
          this.texte(`maj etat=${this.majInfo.etat} taille=${this.majInfo.taille} crc=${crcHex}`);
        } else {
          this.err('mise à jour sans fil : indisponible');
        }
        break;
      case 'recaler':
        this.recaler();
        break;
      case 'carte':
        if (args[0] === 'raz') {
          this.carte.fill(0); this.renvoyerTout();
          if (this.firmware !== 'rust') this.evt('carte effacée'); // rust100/src/systeme.rs:758-761
        } else {
          this.err('commande carte inconnue');
        }
        break;
      case 'radar':
        if (['arret', 'auto', 'balayage', 'fixe', 'suivi'].includes(args[0])) {
          this.radar = args[0];
          if (this.firmware !== 'rust') this.evt(`radar : ${args[0]}`); // rust100/src/systeme.rs:776
        } else {
          this.err(this.firmware === 'rust' ? 'radar : mode inconnu' : 'mode radar inconnu');
        }
        break;
      case 'vitesse': {
        const v = Number(args[0]);
        if (Number.isFinite(v)) this.vitessePct = limiter(v, 10, 100);
        else this.err(this.firmware === 'rust' ? 'vitesse : nombre attendu' : 'vitesse invalide');
        break;
      }
      case 'zone': {
        const r = Number(args[0]);
        if (args.length !== 1 || !Number.isFinite(r)) { this.err('zone : nombre attendu'); break; }
        this.zoneM = Math.max(0, r);
        if (this.zoneM > 0) this.evt(`zone de ${Math.round(this.zoneM * 100)} cm autour d'ici`); // rust100/src/systeme.rs:791
        else this.evt('zone supprimée'); // rust100/src/systeme.rs:794
        break;
      }
      case 'reglage': {
        // Sans argument : tous les réglages en une ligne. « reglage NOM valeur » : enregistrement (bornes du rover).
        if (args.length === 0) { this.texte(`reglage ${Object.entries(this.params).map(([n, p]) => `${n}=${p.v}`).join(' ')}`); break; }
        const p = this.params[args[0]]; const v = Number(args[1]);
        if (!p || args.length !== 2 || !Number.isFinite(v)) { this.err(`reglage : ${args.join(' ')} : inconnu ou invalide`); break; }
        p.v = limiter(v, p.min, p.max);
        this._paramsModifies = true;
        this.texte(`reglage ${args[0]}=${p.v} enregistre`);
        break;
      }
      case 'infos': this.envoyerInfos(); break;
      case 'champ': {
        const disponibles = {
          t: Math.round(this.t * 1000) / 1000,
          plafond: this.plafond,
          frein: this.frein,
          tension: Math.round(this.tension * 100) / 100,
          a_lim: this.aLim,
          cycles: this.cycles,
          vx: Math.round(this.vxb * 1000) / 1000,
          vy: Math.round(this.vyb * 1000) / 1000,
          w: Math.round(this.w * 1000) / 1000,
          tete: Math.round(this.tete * 10) / 10,
          sonar: this.dernierEcho / 100,
          d_libre: this.libreCm === 255 ? -1 : this.libreCm / 100,
          retards: 0,
          pris: 0,
        };
        const noms = args.slice(0, 5);
        if (noms.length === 0) { this.err('champ : au moins un nom attendu'); break; }
        const inconnu = noms.find((n) => !(n in disponibles));
        if (inconnu) { this.err(`champ inconnu : ${inconnu}`); break; }
        this.texte('c ' + noms.map((n) => `${n}=${disponibles[n]}`).join(' '));
        break;
      }
      case 'veille': {
        const v = Number(args[0]);
        if (Number.isFinite(v) && v >= 0) {
          this.veilleS = v;
          if (this.firmware === 'rust') {
            this.evt(v > 0 ? `veille après ${Math.round(v)} s sans ordre` : 'veille désactivée'); // rust100/src/systeme.rs:829,832
          } else {
            this.evt(v > 0 ? `veille après ${v} s` : 'veille désactivée');
          }
        } else this.err('veille : nombre de secondes attendu');
        break;
      }
      case 'materiel':
        if (this.firmware === 'rust') {
          // rust100/src/systeme.rs:878-906
          const marche = this.majInfo.marcheS !== null ? ` marche_s=${this.majInfo.marcheS}` : '';
          this.texte(`materiel cycles=${73120 + Math.round(this.t * 200)} calcul=240 calcul_max=328 duree_max=340 retards=0 err_driver=0 err_centrale=0 mem=148400 pile0=6388 pile1=1756 code_ram=55252 bus_max=0${marche} raz=${this.majInfo.raz}`);
          const [b0, b1] = this.busDiag;
          this.texte(`acquisition bus=0 bus_max=0 age=3972 abrt0=${b0.abrt.toString(16)} lig0=${b0.lig} rep0=${b0.tentatives}/${b0.reprises} ech0=${b0.echeances} actif0=${b0.actifs} abrt1=${b1.abrt.toString(16)} lig1=${b1.lig} rep1=${b1.tentatives}/${b1.reprises} ech1=${b1.echeances} actif1=${b1.actifs}`);
          this.texte('nav pas_us=180 pas_max_us=420 plan_max_us=850 tranche_max_us=910');
        } else if (this.firmware === 'micropython') {
          this.texte(`materiel cycles=${46333 + Math.round(this.t * 100)} calcul=535 calcul_max=1853 duree_max=3183 retards=0 err_driver=0 err_centrale=0 mem=71728`);
        } else {
          this.texte('materiel cycles=' + Math.round(this.t * 100) + ' calcul=700 calcul_max=2000 duree_max=2300 retards=0 err_driver=0 err_centrale=0 mem=73728');
        }
        break;
      case 'liaison':
        if (this.firmware === 'rust') {
          if (args[0] === 'raz') {
            this.liaisonDiag.recus = [0, 0, 0, 0, 0, 0, 0, 0, 0];
            this.liaisonDiag.pertes = 0; this.liaisonDiag.rxerr = 0; this.liaisonDiag.txpleins = 0;
            this.liaisonDiag.file = 0; this.liaisonDiag.ecartMs = 0; this.liaisonDiag.ordreUs = 0;
            this.liaisonDiag.silence = 0;
          }
          const d = this.liaisonDiag;
          const [m, s, u, a, t, p, e, maj, autre] = d.recus;
          const paramerr = d.paramFile + d.paramMaj + d.paramInit + d.paramRep;
          // rust100/liaison/src/diagnostic.rs:91
          this.texte(`liaison m=${m} s=${s} u=${u} a=${a} t=${t} p=${p} e=${e} maj=${maj} autre=${autre} pertes=${d.pertes} rxerr=${d.rxerr} txpleins=${d.txpleins} file=${d.file} ecart_ms=${d.ecartMs} ordre_us=${d.ordreUs} silence=${d.silence} conn=${d.conn} deconn=${d.deconn} raison=${d.raison.toString(16).padStart(2, '0')} int_us=${d.intUs} lat=${d.lat} sup_ms=${d.supMs} mtu=${d.mtu} veille=${d.veille} pris=${d.pris} paramerr=${paramerr} paramfile=${d.paramFile} parammaj=${d.paramMaj} paraminit=${d.paramInit} paramrep=${d.paramRep}`);
        } else {
          this.err(`commande inconnue : ${mot}`);
        }
        break;
      case 'redemarrer':
        if (this.firmware !== 'rust') { this.err(`commande inconnue : ${mot}`); break; }
        if (this._enMouvementPhysique()) { this.err('redemarrer : rover en mouvement'); break; }
        this.surRedemarrage?.({ pourMaj: false });
        break;
      case 'journal':
        if (this.firmware === 'rust' && !this.rustAncien) {
          for (const j of this.journalEmbarque) {
            this.texte(`j ${j.tMs} ${j.nom}${j.valeurs ? ` ${j.valeurs}` : ''}`);
          }
          this.texte(`j fin ${this.journalEmbarque.length} ${this.journalPerdus}`);
        } else {
          this.err(`commande inconnue : ${mot}`);
        }
        break;
      case 'profil':
        if (this.firmware === 'micropython') {
          if (args[0] === 'raz') this.evt('profil remis à zéro');
          else {
            this.texte('profil boucle max=540 moy=210 n=1200');
            this.texte('profil depassements gt2ms=0 gt5ms=0');
          }
        } else {
          this.err('commande inconnue : profil');
        }
        break;
      default: this.err(`commande inconnue : ${mot}`);
    }
  }

  // ===== Sorties en texte =====

  texte(ligne) { this.sortie(encoderTexteRover(ligne)); }
  evt(msg) { this.texte(`evt ${msg}`); }
  err(msg) { this.texte(`err ${msg}`); }
  ligneP(nom) { const p = this.params[nom]; this.texte(`p ${nom} ${p.v} ${p.min} ${p.max}`); }

  /** Lignes envoyées à la connexion : identité du rover et liste des comportements. */
  envoyerInfos() {
    this.texte(`info version=${this.version} nom=${this.nom} cellule=${CELLULE} v_max=${this.params.v_max.v} w_max=${this.params.w_max.v}`);
    // rust100/src/systeme.rs:446 sépare par des espaces ; MicroPython (systeme.py:270) par des virgules
    this.texte(`modes ${this.modes.join(this.firmware === 'rust' ? ' ' : ',')}`);
  }

  // ===== Comportements =====

  /** Arrête tout mouvement et tout comportement (STOP, urgence, manette qui reprend la main). */
  /** Démarre la mission simulée : « mode competition [d1 attente dist1 dist2 vitesse] ». */
  lancerCompetition(args) {
    if (this.mission) { this.err('mission déjà en cours'); return; }
    const v = args.map(Number);
    if (v.some((x) => !(x > 0))) { this.err('mode competition : valeurs invalides'); return; }
    const [d1 = 3, attente = 10.4, dist1 = 0.3, dist2 = 0.1, vitesse = 0.3] = v;
    this.annuler();
    this.mode = 'competition';
    this.mission = { t0: this.t, ev: planifierMission({ d1, attente, dist1, dist2, vitesse }).ev, i: 0 };
    this.avancerMission();
  }

  /** Émet les lignes de mission dont l'heure est passée ; à la fin du déroulé, retour au repos. */
  avancerMission() {
    const m = this.mission;
    if (!m) return;
    while (m.i < m.ev.length && this.t - m.t0 >= m.ev[m.i].t - 1e-9) { this.texte(m.ev[m.i].texte); m.i += 1; }
    if (m.i >= m.ev.length) { this.mission = null; this.mode = 'manuel'; }
  }

  annuler() {
    if (this.mission) { this.texte(`mission fin t=${(this.t - this.mission.t0).toFixed(2)} echec arrêt demandé`); this.mission = null; }
    if (this.firmware === 'rust' && this.mode === 'demo') {
      this.evt('demo arrêtée : arrêt demandé'); // fausse démo : arrêt par le STOP existant
    } else if (this.firmware === 'rust' && (this.mode !== 'manuel' || this.but)) {
      this.evt('objectif abandonné'); // rust100/src/systeme.rs:497
    }
    this.mode = 'manuel'; this.etat = {}; this.but = null;
    this.manette = { vx: 0, vy: 0, w: 0, monde: false, t: -10 };
    this.viderChemin();
  }

  lancerMode(nom, args) {
    if (nom === 'arret' || nom === 'manuel') { this.annuler(); if (this.firmware !== 'rust') this.evt('arrêt'); return; }
    if (!nom || !this.modes.includes(nom)) { this.err(this.firmware === 'rust' ? 'mode indisponible' : `mode inconnu : ${nom}`); return; }
    if (nom === 'competition') { this.lancerCompetition(args); return; }
    this.annuler();
    this.mode = nom;
    const cote = Number(args[0]);
    this.etat = { t0: this.t, x0: this.x, y0: this.y, cap0: this.cap, cote: Number.isFinite(cote) && cote > 0.1 ? Math.min(cote, 1.2) : 0.5 };
    this._noterJournal('mode', nom);

    if (nom === 'aller' && this.firmware === 'rust') {
      if (args.length !== 2) { this.err('mode indisponible'); this.mode = 'manuel'; return; }
      const x = Number(args[0]); const y = Number(args[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) { this.err('objectif : coordonnées invalides'); this.mode = 'manuel'; return; }
      this.evt('en route'); // navigateur/src/lib.rs:396
      this.allerA(x, y, false, true);
      return;
    }
    if (nom === 'course' && this.firmware !== 'demo') { // rust et micropython : même course, « arrivé » à l'arrivée
      if (args.length === 1) {
        const d = Number(args[0]);
        if (!Number.isFinite(d)) { this.err('course : distance invalide'); this.mode = 'manuel'; return; }
        this.evt('course'); // navigateur/src/course.rs / lib.rs:392
        this.allerA(this.x + d * Math.sin(this.cap), this.y + d * Math.cos(this.cap), false, true);
        return;
      }
      if (args.length === 2) {
        const x = Number(args[0]); const y = Number(args[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) { this.err('objectif : coordonnées invalides'); this.mode = 'manuel'; return; }
        this.evt('course');
        this.allerA(x, y, false, true);
        return;
      }
      this.err('mode indisponible');
      this.mode = 'manuel';
      return;
    }
    if (nom === 'chien') {
      this.cible = { ...this.monde.ronde[0] }; this.idxRonde = 1; this.radar = 'suivi';
      if (this.firmware === 'rust') { this.evt('Mode chien : montre-toi !'); return; } // navigateur/src/chien.rs:473
    }
    if (nom === 'explorer') {
      if (this.firmware === 'rust' && args.length >= 1) {
        const d = Number(args[0]);
        if (!Number.isFinite(d) || d <= 0) { this.err('explorer : durée invalide'); this.mode = 'manuel'; return; }
        this.etat.dureeMax = d;
      }
      this.etat.phase = 'scan'; this.etat.tPhase = this.t; this.etat.echecs = []; this.etat.parcouru = 0; this.etat.prec = { x: this.x, y: this.y }; this.radar = 'auto';
      if (this.firmware === 'rust') { this.evt("exploration : j'explore, puis je rentre"); return; } // navigateur/src/explorer.rs:115
    }
    if (nom === 'base') {
      this.allerA(0, 0, true);
      if (this.firmware === 'rust') { this.evt('retour à la base'); return; } // navigateur/src/lib.rs:406
    }
    if (nom === 'patrouille') {
      if (this.firmware === 'rust') {
        const nombres = args.map(Number);
        const invalide = args.length % 2 !== 0 || args.length < 4 || args.length > 12 || nombres.some((v) => !Number.isFinite(v) || Math.abs(v) > 5);
        if (invalide) {
          this.err('patrouille : de 2 à 6 points « x y » en mètres (ex. mode patrouille 0.5 0.5 -0.5 0.5)');
          this.mode = 'manuel';
          return;
        }
        const points = [];
        for (let i = 0; i < nombres.length; i += 2) points.push({ x: nombres[i], y: nombres[i + 1] });
        this.etat.points = points; this.etat.i = 0; this.etat.tour = 0; this.etat.atteints = 0;
        this.evt(`patrouille : ${points.length} points, en boucle`); // navigateur/src/patrouille.rs:46
        return;
      }
      const nombres = args.map(Number).filter(Number.isFinite);
      const points = [];
      for (let i = 0; i + 1 < nombres.length && points.length < 6; i += 2) points.push({ x: nombres[i], y: nombres[i + 1] });
      if (points.length === 0) { this.err('patrouille : donnez au moins un point (x y en mètres)'); this.annuler(); return; }
      this.etat.points = points; this.etat.i = 0;
      this.evt(`patrouille de ${points.length} point${points.length > 1 ? 's' : ''}`);
      return;
    }
    if (nom === 'calibrer' && this.firmware === 'rust') {
      const arg = args[0];
      const etapes = ['court', 'tpm', 'bras', 'lat', 'moteur', 'ff', 'accel', 'a_lin'];
      let etape = 'tout';
      if (arg !== undefined) {
        if (etapes.includes(arg)) etape = arg === 'ff' ? 'moteur' : arg === 'a_lin' ? 'accel' : arg;
        else if (!Number.isFinite(Number(arg))) { this.err('calibrer : étape inconnue'); this.mode = 'manuel'; return; }
      }
      this.etat.etape = etape;
      this.etat.emis = 0;
      this.evt('calibration : je me mesure, ne me touche pas'); // navigateur/src/calibrer.rs:209
      return;
    }
    if (nom === 'autotest' && this.firmware === 'rust') {
      if (args.length > 1 || (args.length === 1 && !Number.isFinite(Number(args[0])))) {
        this.err('autotest : argument invalide');
        this.mode = 'manuel';
        return;
      }
      this.etat.mouvement = args.length === 1 && Number(args[0]) !== 0;
      this.etat.emis = 0;
      this.verdictAutotest = [];
      this.evt(this.etat.mouvement
        ? 'autotest : je vérifie les organes et les roues'
        : 'autotest : je vérifie les organes (les roues ne bougent pas)'); // navigateur/src/autotest.rs:101-105
      return;
    }
    if (nom === 'demo' && this.firmware === 'rust') {
      this.texte('Mode démo : je vérifie que la place est libre'); // fausse démo : vérification sur 2 s, puis tour sur soi
      return;
    }
    if (nom === 'carre' || nom === 'glisse') this.etat.etapes = this.etapesFigure(nom);
    if (nom === 'mur') this.etat.phase = 'cherche';
    this.evt(`mode ${nom}`);
  }

  /** Programme d'un carré (on tourne) ou d'une « glisse » (on garde le cap et on va sur le côté). */
  etapesFigure(nom) {
    const { x0, y0, cap0, cote } = this.etat;
    const etapes = [];
    let x = x0; let y = y0;
    if (nom === 'carre') {
      // Avancer, pivoter de 90° à droite, avancer... quatre fois, puis retrouver le cap de départ.
      for (let k = 0; k < 4; k++) {
        const cap = cap0 + (k * Math.PI) / 2;
        if (k > 0) etapes.push({ cap });
        x += Math.sin(cap) * cote; y += Math.cos(cap) * cote;
        etapes.push({ x, y, cap });
      }
      etapes.push({ cap: cap0 });
    } else {
      // Glisse : avant, droite, arrière, gauche (repère du rover au départ), sans jamais tourner.
      for (const [rx, ry] of [[0, 1], [1, 0], [0, -1], [-1, 0]]) {
        x += (rx * Math.cos(cap0) + ry * Math.sin(cap0)) * cote;
        y += (-rx * Math.sin(cap0) + ry * Math.cos(cap0)) * cote;
        etapes.push({ x, y, cap: cap0 });
      }
    }
    return etapes;
  }

  allerA(x, y, base = false, garder = false) {
    if (!base && !garder) this.annuler();
    const lim = (TAILLE_CARTE / 2) * CELLULE - 0.03;
    this.but = this.fenetre ? { x, y, base } : { x: limiter(x, -lim, lim), y: limiter(y, -lim, lim), base };
    this.tReplan = -10;
    this.tBloque = 0;
    this.tAller = this.t;
  }

  recaler() {
    // La position actuelle devient l'origine : on exprime tout le monde dans le nouveau repère.
    const c = Math.cos(this.cap); const s = Math.sin(this.cap);
    const conv = (px, py) => { const dx = px - this.x; const dy = py - this.y; return [dx * c - dy * s, dx * s + dy * c]; };
    this.monde.segments = this.monde.segments.map((g) => {
      const [ax, ay] = conv(g.ax, g.ay); const [bx, by] = conv(g.bx, g.by);
      return { ax, ay, bx, by };
    });
    this.monde.cercles = this.monde.cercles.map((k) => { const [x, y] = conv(k.x, k.y); return { ...k, x, y }; });
    this.monde.ronde = this.monde.ronde.map((p) => { const [x, y] = conv(p.x, p.y); return { x, y }; });
    if (this.cible) { const [x, y] = conv(this.cible.x, this.cible.y); this.cible = { x, y }; }
    this.x = 0; this.y = 0; this.cap = 0;
    this.carte.fill(0);
    if (this.fenetre) { this.ox = -TAILLE_CARTE / 2; this.oy = -TAILLE_CARTE / 2; this.versionOrigine = (this.versionOrigine + 1) & 0xff; this.envoyerOrigine(); this.renvoyerTout(); }
    this.annuler();
    this.evt(this.firmware === 'rust' ? 'position remise à zéro' : 'recalé : nouvelle origine');
  }

  // ===== Planification sur la carte connue =====

  /** Grille des cases interdites : cases occupées gonflées. */
  grilleBloquee() {
    const bloque = new Uint8Array(this.carte.length);
    for (let l = 0; l < TAILLE_CARTE; l++) {
      for (let c = 0; c < TAILLE_CARTE; c++) {
        if (this.carte[l * TAILLE_CARTE + c] !== CASE_OCCUPEE) continue;
        for (const [dx, dy] of DISQUE) {
          if (dansCarte(c + dx, l + dy)) bloque[(l + dy) * TAILLE_CARTE + c + dx] = 1;
        }
      }
    }
    // Le rover est forcément quelque part : on dégage ses abords immédiats.
    const c0 = this.caseX(this.x); const l0 = this.caseY(this.y);
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (dansCarte(c0 + dx, l0 + dy)) bloque[(l0 + dy) * TAILLE_CARTE + c0 + dx] = 0;
    return bloque;
  }

  /**
   * Plus court chemin (parcours en largeur, 8 voisins) du rover jusqu'à (bx, by).
   * Les cases inconnues sont franchissables, les cases occupées gonflées non.
   * Renvoie une liste de points { x, y } en mètres, simplifiée, ou null s'il n'y a pas de chemin.
   */
  trouverChemin(bx, by, seulementLibre = false) {
    const N = TAILLE_CARTE;
    const bloque = this.grilleBloquee();
    const passe = (i) => !bloque[i] && (!seulementLibre || this.carte[i] === CASE_LIBRE);
    const depart = limiter(this.caseY(this.y), 0, N - 1) * N + limiter(this.caseX(this.x), 0, N - 1);
    let but = limiter(this.caseY(by), 0, N - 1) * N + limiter(this.caseX(bx), 0, N - 1);
    const pere = new Int16Array(N * N).fill(-2);
    pere[depart] = -1;
    const file = [depart];
    const voisins = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    let trouve = false; let meilleur = depart; let meilleureD = Infinity;
    const cb = but % N; const lb = Math.floor(but / N);
    for (let tete = 0; tete < file.length; tete++) {
      const i = file[tete];
      const c = i % N; const l = Math.floor(i / N);
      const d = (c - cb) ** 2 + (l - lb) ** 2;
      if (d < meilleureD) { meilleureD = d; meilleur = i; }
      if (i === but) { trouve = true; break; }
      for (const [dx, dy] of voisins) {
        const nc = c + dx; const nl = l + dy;
        if (!dansCarte(nc, nl)) continue;
        const j = nl * N + nc;
        if (pere[j] !== -2 || !passe(j)) continue;
        // pas de coupe-coin : en diagonale, les deux cases voisines doivent être libres
        if (dx !== 0 && dy !== 0 && (!passe(l * N + nc) || !passe(nl * N + c))) continue;
        pere[j] = i;
        file.push(j);
      }
    }
    // But inatteignable (dans un obstacle) : on se contente de la case atteignable la plus proche.
    if (!trouve) { if (meilleur === depart || meilleureD > 25) return null; but = meilleur; }
    const cases = [];
    for (let i = but; i !== -1; i = pere[i]) cases.push(i);
    cases.reverse();
    // Simplification : on saute les cases intermédiaires tant que la ligne droite est dégagée.
    const droit = (a, b) => {
      const ca = a % N; const la = Math.floor(a / N); const cb2 = b % N; const lb2 = Math.floor(b / N);
      const n = Math.max(Math.abs(cb2 - ca), Math.abs(lb2 - la)) * 2;
      for (let k = 1; k < n; k++) {
        const c = Math.round(ca + ((cb2 - ca) * k) / n); const l = Math.round(la + ((lb2 - la) * k) / n);
        if (!passe(l * N + c)) return false;
      }
      return true;
    };
    const points = [];
    let a = 0;
    while (a < cases.length - 1) {
      let b = cases.length - 1;
      while (b > a + 1 && !droit(cases[a], cases[b])) b--;
      points.push({ x: this.centreX(cases[b] % N), y: this.centreY(Math.floor(cases[b] / N)) });
      a = b;
    }
    // le dernier point est exactement le but demandé (si on l'a atteint)
    if (trouve && points.length) points[points.length - 1] = { x: bx, y: by };
    return points;
  }

  /** Cherche la case libre la plus proche qui touche de l'inconnu (frontière d'exploration). */
  trouverFrontiere() {
    const N = TAILLE_CARTE;
    const bloque = this.grilleBloquee();
    const depart = limiter(this.caseY(this.y), 0, N - 1) * N + limiter(this.caseX(this.x), 0, N - 1);
    const vu = new Uint8Array(N * N); vu[depart] = 1;
    const file = [depart];
    const echecs = this.etat.echecs ?? [];
    for (let tete = 0; tete < file.length; tete++) {
      const i = file[tete]; const c = i % N; const l = Math.floor(i / N);
      if (i !== depart && this.carte[i] === CASE_LIBRE && !bloque[i]) {
        let inconnues = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (dansCarte(c + dx, l + dy) && this.carte[(l + dy) * N + c + dx] === CASE_INCONNUE) inconnues++;
        }
        const refuse = echecs.some(([ec, el]) => Math.abs(ec - c) <= 4 && Math.abs(el - l) <= 4);
        if (inconnues >= 3 && !refuse) return { c, l, x: this.centreX(c), y: this.centreY(l) };
      }
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nc = c + dx; const nl = l + dy;
        if (!dansCarte(nc, nl)) continue;
        const j = nl * N + nc;
        if (!vu[j] && this.carte[j] === CASE_LIBRE && !bloque[j]) { vu[j] = 1; file.push(j); }
      }
    }
    return null;
  }

  viderChemin() { this.chemin = []; this.envoyerChemin(); }

  envoyerChemin() {
    const cle = this.chemin.map((p) => `${Math.round(p.x * 1000)},${Math.round(p.y * 1000)}`).join(';');
    if (cle === this.cheminEnvoye) return;
    this.cheminEnvoye = cle;
    const c = this.fenetre ? this.centreFenetre() : { x: 0, y: 0 };
    this.sortie(encoderChemin(this.chemin.map((p) => ({ x: (p.x - c.x) * 1000, y: (p.y - c.y) * 1000 }))));
  }

  /** Suit this.chemin. Renvoie { vx, vy, w, fini } dans le repère du rover (m/s, rad/s). */
  suivreChemin(vmax) {
    while (this.chemin.length > 1 && Math.hypot(this.chemin[0].x - this.x, this.chemin[0].y - this.y) < 0.08) this.chemin.shift();
    const p = this.chemin[0];
    if (!p) return { vx: 0, vy: 0, w: 0, fini: true };
    const dx = p.x - this.x; const dy = p.y - this.y;
    const d = Math.hypot(dx, dy);
    const dernier = this.chemin.length === 1;
    if (dernier && d < 0.05) { this.chemin.shift(); return { vx: 0, vy: 0, w: 0, fini: true }; }
    const dFin = Math.hypot(this.chemin[this.chemin.length - 1].x - this.x, this.chemin[this.chemin.length - 1].y - this.y);
    const bearing = Math.atan2(dx, dy);
    const err = enrouler(bearing - this.cap);
    const vit = Math.min(vmax, Math.max(0.1, 1.4 * dFin)) * Math.max(0.3, Math.cos(Math.min(Math.abs(err), 1.3)));
    const c = Math.cos(this.cap); const s = Math.sin(this.cap);
    const wx = (dx / d) * vit; const wy = (dy / d) * vit;
    const w = d > 0.25 ? limiter(this.params.gain_cap.v * err, -1.8, 1.8) : 0;
    return { vx: wx * c - wy * s, vy: wx * s + wy * c, w, fini: false };
  }

  /** Va vers un point (sans planifier) en tenant un cap. Renvoie { vx, vy, w, fini }. */
  allerDirect(x, y, cap, vmax) {
    const dx = x - this.x; const dy = y - this.y;
    const d = Math.hypot(dx, dy);
    const errCap = cap == null ? 0 : enrouler(cap - this.cap);
    const w = limiter(this.params.gain_cap.v * errCap, -1.5, 1.5);
    let vx = 0; let vy = 0;
    if (d > 0.025) {
      const vit = Math.min(vmax, Math.max(0.06, 1.5 * d));
      const wx = (dx / d) * vit; const wy = (dy / d) * vit;
      const c = Math.cos(this.cap); const s = Math.sin(this.cap);
      vx = wx * c - wy * s; vy = wx * s + wy * c;
    }
    const fini = d <= 0.03 && Math.abs(errCap) < radians(3);
    return { vx, vy, w, fini };
  }

  /** Planifie (si besoin) puis suit un but. Renvoie la commande, ou null si le but est inaccessible. */
  poursuivre(but, vmax, periode = 1.0, seulementLibre = false) {
    if (this.t - this.tReplan >= periode) {
      this.tReplan = this.t;
      const chemin = this.trouverChemin(but.x, but.y, seulementLibre);
      if (!chemin) { this.chemin = []; this.envoyerChemin(); return null; }
      this.chemin = chemin;
      this.envoyerChemin();
    }
    return this.suivreChemin(vmax);
  }

  // ===== Commande de chaque comportement (retourne vx, vy en m/s, w en rad/s, repère du rover) =====

  calculerCommande(dt) {
    const vmax = this.params.v_max.v * (this.vitessePct / 100);
    const nul = { vx: 0, vy: 0, w: 0 };
    const tm = this.t - this.etat.t0; // temps écoulé dans le comportement
    if (this.mode === 'patrouille' && !this.but) {
      const p = this.etat.points[this.etat.i];
      this.allerA(p.x, p.y, false, true);
    }
    // --- Aller en un point (toucher sur la carte) ou retour à la base ---
    if (this.but) {
      if (this.t - this.tAller > 90) { this.err('trop long : abandon'); this.annuler(); return nul; }
      if (this.tObstacle > 2) this.tReplan = -10; // bloqué un moment : on replanifie avec la carte à jour
      if (this.tObstacle > 7) { this.err('bloqué par un obstacle'); this.annuler(); return nul; }
      const cmd = this.poursuivre(this.but, vmax);
      if (!cmd) { this.err('pas de chemin vers ce point'); this.annuler(); return nul; }
      // En patrouille, 12 cm suffisent : un point trop près d'un obstacle n'arrêterait pas la boucle.
      if (this.mode === 'patrouille' && !cmd.fini && Math.hypot(this.but.x - this.x, this.but.y - this.y) < 0.12) cmd.fini = true;
      if (cmd.fini && this.mode === 'patrouille') {
        const pt = this.etat.points[this.etat.i];
        if (this.firmware === 'rust') {
          this.etat.atteints = (this.etat.atteints ?? 0) + 1;
          // navigateur/src/patrouille.rs:87
          this.evt(`patrouille : point ${this.etat.i + 1}/${this.etat.points.length} atteint (${pt.x.toFixed(2)} ; ${pt.y.toFixed(2)})`);
        } else {
          this.evt(`point ${this.etat.i + 1} atteint`);
        }
        this.etat.i = (this.etat.i + 1) % this.etat.points.length; // on repart au premier point : patrouille en boucle
        if (this.firmware === 'rust' && this.etat.i === 0) {
          this.etat.tour = (this.etat.tour ?? 0) + 1;
          this.evt(`patrouille : tour ${this.etat.tour} terminé (${this.etat.atteints}/${this.etat.points.length} points)`);
          this.etat.atteints = 0;
        }
        this.but = null;
        return nul;
      }
      if (cmd.fini) {
        this.tArrive = this.t;
        const msg = this.but.base ? (this.firmware === 'rust' ? 'à la base' : 'de retour à la base') : 'arrivé';
        this.mode = 'manuel'; this.etat = {}; this.but = null; this.viderChemin();
        this.evt(msg);
        return nul;
      }
      return cmd;
    }
    switch (this.mode) {
      case 'manuel': return this.commandeManuelle(vmax);
      case 'chien': return this.comportementChien(dt, vmax);
      case 'explorer': return this.comportementExplorer(dt, vmax);
      case 'carre':
      case 'glisse': return this.comportementFigure(vmax);
      case 'danse': {
        if (tm > 14) { this.evt('danse terminée'); this.mode = 'manuel'; this.etat = {}; return nul; }
        const ph = tm * 2 * Math.PI;
        return { vx: 0.22 * Math.sin(ph / 2.5), vy: 0.1 * Math.sin(ph / 1.25), w: 1.8 * Math.sin(ph / 3.5) };
      }
      case 'slalom': {
        const devant = lancer(this.monde, this.x, this.y, Math.sin(this.cap), Math.cos(this.cap));
        if (tm > 14 || devant < 0.5) { this.evt('slalom terminé'); this.mode = 'manuel'; this.etat = {}; return nul; }
        return { vx: 0.2 * Math.sin((tm * 2 * Math.PI) / 3), vy: Math.min(vmax, 0.25), w: 0 };
      }
      case 'calibrer': {
        if (this.firmware === 'rust') return this.comportementCalibrerRust(tm);
        const fait = Math.abs(enrouler(this.cap - this.etat.cap0));
        if (tm > 1 && (fait < 0.12 || tm > 6.5)) {
          this.texte('calib gyro_biais=0.0031 echelle=1.002 deriv=0.04');
          this.evt('calibration terminée');
          this.annuler();
          return nul;
        }
        return { vx: 0, vy: 0, w: 1.2 };
      }
      case 'autotest': return this.comportementAutotestRust(tm);
      case 'demo': return this.comportementDemoRust(tm);
      case 'mur': return this.comportementMur(tm, vmax);
      default: return nul;
    }
  }

  commandeManuelle(vmax) {
    const m = this.manette;
    if (this.t - m.t > 0.4) {
      // Plus d'ordre depuis 0,4 s : arrêt de sécurité (drapeau « garde » si le dernier ordre bougeait).
      if (m.vx || m.vy || m.w) { this.garde = true; this.manette = { ...m, vx: 0, vy: 0, w: 0 }; }
      return { vx: 0, vy: 0, w: 0 };
    }
    let vx = (m.vx / 100) * vmax; let vy = (m.vy / 100) * vmax;
    if (m.monde) { // repère du monde : la direction ne dépend pas du cap
      const c = Math.cos(this.cap); const s = Math.sin(this.cap);
      [vx, vy] = [vx * c - vy * s, vx * s + vy * c];
    }
    return { vx, vy, w: (m.w / 100) * this.params.w_max.v * (this.vitessePct / 100) };
  }

  comportementChien(dt, vmax) {
    // La cible avance sur sa ronde à 0,25 m/s.
    const ronde = this.monde.ronde;
    const objectif = ronde[this.idxRonde % ronde.length];
    const dx = objectif.x - this.cible.x; const dy = objectif.y - this.cible.y;
    const d = Math.hypot(dx, dy);
    if (d < 0.05) this.idxRonde++;
    else { this.cible.x += (dx / d) * 0.25 * dt; this.cible.y += (dy / d) * 0.25 * dt; }
    const dc = Math.hypot(this.cible.x - this.x, this.cible.y - this.y);
    if (dc <= this.params.dist_suivi.v) { this.chemin = []; this.envoyerChemin(); this.tReplan = -10; return this.regarder(this.cible, 0.5); }
    const cmd = this.poursuivre(this.cible, vmax, 0.5);
    return cmd ? { vx: cmd.vx, vy: cmd.vy, w: cmd.w } : { vx: 0, vy: 0, w: 0 };
  }

  /** Tourne sur place pour faire face à un point. */
  regarder(p, gain) {
    const err = enrouler(Math.atan2(p.x - this.x, p.y - this.y) - this.cap);
    return { vx: 0, vy: 0, w: limiter(gain * this.params.gain_cap.v * err, -1.5, 1.5) };
  }

  comportementExplorer(dt, vmax) {
    const e = this.etat;
    const nul = { vx: 0, vy: 0, w: 0 };
    if (e.phase === 'scan') { // un tour sur place pour regarder tout autour
      if (this.t - e.tPhase > 3.4) { e.phase = 'cherche'; return nul; }
      return { vx: 0, vy: 0, w: 2.0 };
    }
    if (e.phase === 'cherche') {
      const f = this.trouverFrontiere();
      if (!f) {
        if (this.firmware === 'rust') {
          this.evt('plus rien à découvrir'); // navigateur/src/explorer.rs:185
          this.evt('retour à la base'); // navigateur/src/explorer.rs:212
          const d = (e.parcouru ?? 0).toFixed(1);
          const duree = Math.round(this.t - e.t0);
          // navigateur/src/explorer.rs:267
          this.evt(`bilan : 3.2 m² explorés, ${d} m parcourus en ${duree} s (retour à 2 cm de la base)`);
        } else {
          this.evt('exploration terminée');
        }
        this.mode = 'manuel'; this.etat = {}; this.but = null; this.viderChemin();
        return nul;
      }
      e.but = f; e.tBut = this.t; e.phase = 'va'; this.tReplan = -10;
      return nul;
    }
    // phase 'va'
    const cmd = this.poursuivre(e.but, vmax, 1.2, true);
    const trop = this.t - e.tBut > 25 || this.tObstacle > 3;
    if (!cmd || cmd.fini || trop) {
      e.echecs.push([e.but.c, e.but.l]);
      this.chemin = []; this.envoyerChemin();
      e.phase = 'scan'; e.tPhase = this.t; this.tObstacle = 0;
      return nul;
    }
    return cmd;
  }

  comportementFigure(vmax) {
    const e = this.etat;
    const etape = e.etapes[e.i ?? (e.i = 0)];
    if (!etape) { this.evt('figure terminée'); this.annuler(); return { vx: 0, vy: 0, w: 0 }; }
    if (this.tObstacle > 1.5) { this.err('obstacle sur le trajet : abandon'); this.annuler(); return { vx: 0, vy: 0, w: 0 }; }
    const cmd = etape.x === undefined
      ? { vx: 0, vy: 0, w: limiter(this.params.gain_cap.v * enrouler(etape.cap - this.cap), -1.5, 1.5), fini: Math.abs(enrouler(etape.cap - this.cap)) < radians(3) }
      : this.allerDirect(etape.x, etape.y, etape.cap, Math.min(vmax, 0.3));
    if (cmd.fini) e.i++;
    return cmd;
  }

  comportementCalibrerRust(tm) {
    const etape = this.etat.etape ?? 'tout';
    const toutes = etape === 'tout' || etape === 'court';
    const lignes = [];
    if (toutes || etape === 'tpm' || etape === 'lat') lignes.push('calib mur=0.68 perpendiculaire=0.5'); // calibrer.rs:701
    if (toutes || etape === 'tpm') lignes.push('calib tpm=14120 (avant 14000)'); // calibrer.rs:972
    if (toutes || etape === 'bras') lignes.push('calib bras=0.1320 (avant 0.1300)'); // calibrer.rs:453
    if (toutes || etape === 'lat') lignes.push('calib lat=1.215 (avant 1.200)'); // calibrer.rs:991
    if (toutes || etape === 'moteur') lignes.push('calib ff_zm=448 ff_v1=8520 ff_v2=10790 (erreur 1.8 %)'); // calibrer.rs:1063
    if (toutes || etape === 'accel') lignes.push('calib a_lin=1.28 (patinage à 1.6)'); // calibrer.rs:1111
    const nb = lignes.filter((l) => !l.startsWith('calib mur=')).length;
    const step = Math.floor(tm / 0.35);
    while ((this.etat.emis ?? 0) < Math.min(step, lignes.length)) {
      this.texte(lignes[this.etat.emis++]);
    }
    if (tm >= lignes.length * 0.35 + 0.35) {
      this.texte('calib enregistré flash'); // calibrer.rs:1147
      this.evt(`calibration finie : ${nb} réglages enregistrés`); // calibrer.rs:1149
      this.mode = 'manuel'; this.etat = {}; this.viderChemin();
      return { vx: 0, vy: 0, w: 0 };
    }
    return { vx: 0, vy: 0, w: 0.8 };
  }

  comportementAutotestRust(tm) {
    // navigateur/src/autotest.rs:245-365,461
    const lignes = [
      `autotest : tension : ${this.tension.toFixed(1)} V : OK`,
      'autotest : pilote des moteurs : répond : OK',
      'autotest : centrale : répond, gyroscope prêt : OK',
      'autotest : sonar : 32 tirs, 12 directions avec écho : OK',
      'autotest : servo : les échos changent avec le gisement (0.42 m d\'écart) : OK',
    ];
    if (this.etat.mouvement) {
      lignes.push(
        'autotest : roue avant gauche : sens et encodeur corrects (1850 et 1820 tops/s) : OK',
        'autotest : roue arrière gauche : sens et encodeur corrects (1840 et 1810 tops/s) : OK',
        'autotest : roue avant droit : sens et encodeur corrects (1860 et 1830 tops/s) : OK',
        'autotest : roue arrière droit : sens et encodeur corrects (1845 et 1815 tops/s) : OK',
      );
    }
    const step = Math.floor(tm / 0.2);
    while ((this.etat.emis ?? 0) < Math.min(step, lignes.length)) {
      const l = lignes[this.etat.emis++];
      this.verdictAutotest.push(l);
      this.evt(l);
    }
    if (tm >= lignes.length * 0.2 + 0.25) {
      const fin = 'autotest : tout va bien';
      this.verdictAutotest.push(fin);
      this.evt(fin);
      this.mode = 'manuel'; this.etat = {}; this.viderChemin();
    }
    return { vx: 0, vy: 0, w: 0 };
  }

  /** Fausse démo accélérée (Rust) : vérification sur 2 s, refus si un mur est à moins de 65 cm, sinon tour sur soi. */
  comportementDemoRust(tm) {
    const nul = { vx: 0, vy: 0, w: 0 };
    if (this.etat.verifie === undefined && tm >= 2) {
      const devant = lancer(this.monde, this.x, this.y, Math.sin(this.cap), Math.cos(this.cap));
      this.etat.verifie = devant >= 0.65;
      if (!this.etat.verifie) {
        this.err("demo : devant, c'est un mur et pas un objet");
        this.mode = 'manuel'; this.etat = {};
        return nul;
      }
      this.texte('demo : place libre, objet à 0.50 m');
    }
    if (this.etat.verifie === undefined) return nul;
    if (tm >= 20) {
      this.evt('demo finie : 20 s, 3.0 m'); // valeurs fixes de la fausse démo
      this.mode = 'manuel'; this.etat = {};
      return nul;
    }
    return { vx: 0, vy: 0, w: 0.8 };
  }

  comportementMur(tm, vmax) {
    // Longe un mur à sa droite en gardant 0,30 m : avance, corrige sur le côté, tourne aux angles.
    const c = Math.cos(this.cap); const s = Math.sin(this.cap);
    const dF = lancer(this.monde, this.x, this.y, s, c);
    const dD = lancer(this.monde, this.x, this.y, c, -s) - RAYON;
    if (tm > 50) { this.evt('tour de pièce terminé'); this.annuler(); return { vx: 0, vy: 0, w: 0 }; }
    const v = Math.min(vmax, 0.28);
    if (dF < 0.5) return { vx: 0, vy: 0, w: -1.2 }; // mur devant : on tourne à gauche
    if (this.etat.phase === 'cherche') {
      if (dD < 0.45) this.etat.phase = 'longe';
      return { vx: 0, vy: v, w: 0 };
    }
    const ecart = Number.isFinite(dD) ? dD - 0.3 : 0; // > 0 : trop loin du mur
    return { vx: limiter(1.5 * ecart, -0.15, 0.15), vy: v, w: 0 };
  }

  // ===== Physique =====

  pas(dt = PAS) {
    this.t += dt;
    this.cycles += Math.round(dt * 200);
    this.majCible(dt);
    this.avancerMission();
    let cmd = this.mission ? { vx: 0, vy: 0, w: 0 } : this.calculerCommande(dt);
    cmd = this.appliquerSecurites(cmd);
    this.integrer(cmd, dt);
    this.recentrerFenetre();
    const repos = this.mode === 'manuel' && !this.but && Math.hypot(this.vxb, this.vyb) < 0.01 && Math.abs(this.w) < 0.02;
    if (this.veilleS > 0 && !this.veille && repos && this.t - this.tOrdre > this.veilleS) { this.veille = true; this.evt('veille : tête et moteurs au repos'); }
    if (this.veille && !repos) { this.veille = false; this.evt('réveil'); }
    if (!this.veille) this.balayerSonar(dt);
    this.tension = Math.max(5.5, this.tension - 0.0006 * dt * (1 + 3 * Math.hypot(this.vxb, this.vyb)));
    // Cadences d'émission : ÉTAT 10 Hz, POINTS 10 Hz, CARTE 4 Hz.
    this.cpt.etat += dt; this.cpt.points += dt; this.cpt.carte += dt; this.cpt.origine = (this.cpt.origine ?? 0) + dt;
    if (this.cpt.origine >= 1) { this.cpt.origine = 0; this.envoyerOrigine(); }
    if (this.cpt.points >= 0.1) { this.cpt.points = 0; this.envoyerPoints(); }
    if (this.cpt.etat >= 0.1) { this.cpt.etat = 0; this.envoyerEtat(); }
    if (this.cpt.carte >= (this.fenetre ? 0.1 : 0.25)) { this.cpt.carte = 0; this.envoyerCarte(); }
  }

  majCible(dt) {
    // Hors du mode chien, la cible n'existe plus.
    if (this.mode !== 'chien' && this.cible) {
      this.cible = null;
      if (this.radar === 'suivi') this.radar = 'auto';
    }
  }

  /** Arrêt devant un obstacle, urgence, vitesse maximale. */
  appliquerSecurites(cmd) {
    let { vx, vy, w } = cmd;
    this.obstacle = false;
    const vit = Math.hypot(vx, vy);
    this.libreCm = 255;
    this.plafond = -1;
    this.frein = 0;
    if (vit > 0.02) {
      const c = Math.cos(this.cap); const s = Math.sin(this.cap);
      const wx = (vx * c + vy * s) / vit; const wy = (-vx * s + vy * c) / vit;
      // trois rayons : centre et deux côtés du châssis
      let d = Infinity;
      for (const off of [-LARGEUR_ROVER / 2, 0, LARGEUR_ROVER / 2]) d = Math.min(d, lancer(this.monde, this.x - wy * off, this.y + wx * off, wx, wy));
      const marge = d - RAYON;
      const arret = this.params.dist_arret.v;
      // « zone non regardée » : la case devant n'est pas encore connue
      const cc = this.caseX(this.x + wx * 0.3); const ll = this.caseY(this.y + wy * 0.3);
      this.aveugle = dansCarte(cc, ll) && this.carte[ll * TAILLE_CARTE + cc] === CASE_INCONNUE && this.mode !== 'manuel';
      this.libreCm = this.aveugle ? 255 : Math.round(limiter(marge * 100, 0, 254));
      let k = 1;
      if (this.params.reflexe.v >= 0.5) {
        if (marge < arret) { k = 0; this.obstacle = true; this.plafond = 0; this.frein = 1; }
        else if (marge < arret + 0.15) { k = (marge - arret) / 0.15; this.plafond = Math.round(vit * k * 100) / 100; this.frein = 1; }
      }
      if (this.aveugle && this.params.carte_on.v >= 0.5) {
        k = Math.min(k, 0.5);
        const pv = Math.round(vit * k * 100) / 100;
        if (this.plafond < 0 || pv < this.plafond) { this.plafond = pv; this.frein = 2; }
      }
      vx *= k; vy *= k;
    } else this.aveugle = false;
    this.tObstacle = this.obstacle && this.mode !== 'manuel' ? this.tObstacle + PAS : 0;
    if (this.urgence) { vx = 0; vy = 0; w = 0; }
    return { vx: limiter(vx, -1, 1), vy: limiter(vy, -1, 1), w: limiter(w, -this.params.w_max.v, this.params.w_max.v) };
  }

  integrer(cmd, dt) {
    const accel = this.params.accel.v * (this.urgence ? 5 : 1) * dt;
    const approche = (v, cible, max) => v + limiter(cible - v, -max, max);
    this.vxb = approche(this.vxb, cmd.vx, accel);
    this.vyb = approche(this.vyb, cmd.vy, accel);
    this.w = approche(this.w, cmd.w, 8 * dt * (this.urgence ? 3 : 1));
    const c = Math.cos(this.cap); const s = Math.sin(this.cap);
    const dx = (this.vxb * c + this.vyb * s) * dt;
    const dy = (-this.vxb * s + this.vyb * c) * dt;
    const libre = (x, y) => distanceObstacle(this.monde, x, y) > RAYON;
    const avant = [this.x, this.y];
    if (libre(this.x + dx, this.y + dy)) { this.x += dx; this.y += dy; }
    else if (libre(this.x + dx, this.y)) this.x += dx; // on glisse le long de l'obstacle
    else if (libre(this.x, this.y + dy)) this.y += dy;
    this.cap = enrouler(this.cap + this.w * dt);
    // Roue bloquée : on commande du mouvement et le rover n'avance pas.
    const attendu = Math.hypot(dx, dy); const reel = Math.hypot(this.x - avant[0], this.y - avant[1]);
    this.patine = attendu > 0.002 && reel < 0.6 * attendu && reel >= 0.2 * attendu;
    if (attendu > 0.002 && reel < 0.2 * attendu) this.tBloque += dt; else this.tBloque = Math.max(0, this.tBloque - dt);
    this.vitesseReelle = Math.hypot(this.vxb, this.vyb);
  }

  // ===== Sonar =====

  balayerSonar(dt) {
    const vt = this.params.vitesse_tete.v * dt;
    let cible = 0; let amp = 90; let centre = 0;
    switch (this.radar) {
      case 'arret': case 'fixe': amp = 0; break;
      case 'suivi':
        amp = 0;
        if (this.cible) cible = limiter(degres(enrouler(Math.atan2(this.cible.x - this.x, this.cible.y - this.y) - this.cap)), -90, 90);
        break;
      case 'auto':
        amp = 70;
        if (Math.hypot(this.vxb, this.vyb) > 0.05) centre = limiter(degres(Math.atan2(this.vxb, this.vyb)), -20, 20);
        break;
      default: break;
    }
    if (amp === 0) {
      this.tete += limiter(cible - this.tete, -vt, vt);
    } else {
      this.tete += this.sensTete * vt;
      const hi = Math.min(90, centre + amp); const lo = Math.max(-90, centre - amp);
      if (this.tete >= hi) { this.tete = hi; this.sensTete = -1; }
      if (this.tete <= lo) { this.tete = lo; this.sensTete = 1; }
    }
    if (this.radar === 'arret') return;
    const a = this.cap + radians(this.tete);
    const dx = Math.sin(a); const dy = Math.cos(a);
    const capteur = positionSonar(this.x, this.y, this.cap); // le capteur est à 9,5 cm devant le centre
    let d = lancer(this.monde, capteur.x, capteur.y, dx, dy);
    const echo = d <= SONAR_MAX;
    if (echo) d += (this.alea() - 0.5) * 0.01;
    const portee = echo ? d : SONAR_MAX;
    this.marquerRayon(capteur.x, capteur.y, dx, dy, portee, echo);
    this.dernierEcho = echo ? Math.max(1, Math.round(d * 100)) : 255;
    this.echos.push({
      gisement: this.tete, distance: echo ? Math.round(d * 1000) : 0,
      x: (capteur.x + dx * portee) * 1000, y: (capteur.y + dy * portee) * 1000, t: Math.round(this.t * 1000) & 0xffff,
    });
  }

  /** Met la carte à jour : cases traversées = libres, case touchée = occupée. */
  marquerRayon(ox, oy, dx, dy, portee, echo) {
    const px = -dy; const py = dx; // perpendiculaire (pour élargir un peu le faisceau)
    const poser = (s, decal, valeur) => {
      const c = this.caseX(ox + dx * s + px * decal); const l = this.caseY(oy + dy * s + py * decal);
      if (!dansCarte(c, l)) return;
      const i = l * TAILLE_CARTE + c;
      if (valeur === CASE_OCCUPEE) this.carte[i] = CASE_OCCUPEE;
      else if (this.carte[i] === CASE_INCONNUE) this.carte[i] = CASE_LIBRE;
    };
    for (let s = 0.06; s < portee - CELLULE * 0.6; s += CELLULE * 0.5) {
      const demi = s * 0.04;
      for (let o = -demi; o <= demi + 1e-6; o += CELLULE * 0.5) poser(s, o, CASE_LIBRE);
    }
    if (echo) {
      const demi = portee * 0.04;
      for (let o = -demi; o <= demi + 1e-6; o += CELLULE * 0.5) poser(portee + 0.005, o, CASE_OCCUPEE);
    }
  }

  // ===== Émission des trames =====

  drapeaux() {
    const f = {
      urgence: this.urgence, garde: this.garde, obstacle: !!this.obstacle, laisse: false,
      blocage: this.tBloque > 0.6, patine: !!this.patine, batterie: this.tension < 6.8,
      driver_ko: false, imu_ko: false, arrive: this.t - this.tArrive < 2.5, gyro_ok: true,
      aveugle: !!this.aveugle, sature: false, retard: false,
      mouvement: (this.vitesseReelle ?? 0) > 0.02 || Math.abs(this.w) > 0.05,
      cible: !!this.cible, souleve: false,
    };
    return assemblerDrapeaux(f);
  }

  envoyerEtat() {
    let cibleGis = 0; let cibleD = 0;
    if (this.cible) {
      cibleGis = degres(enrouler(Math.atan2(this.cible.x - this.x, this.cible.y - this.y) - this.cap));
      cibleD = Math.hypot(this.cible.x - this.x, this.cible.y - this.y) * 100;
    }
    const c = this.fenetre ? this.centreFenetre() : { x: 0, y: 0 };
    this.sortie(encoderEtat({
      versionOrigine: this.fenetre ? this.versionOrigine : undefined,
      x: (this.x - c.x) * 1000, y: (this.y - c.y) * 1000, cap: degres(this.cap), drapeaux: this.drapeaux(),
      comportement: this.but && !this.but.base && this.mode === 'manuel' ? 0 : Math.max(0, this.modes.indexOf(this.mode)),
      tension: this.tension + (this.alea() - 0.5) * 0.04, tete: this.tete, sonar: this.dernierEcho,
      cibleGis, cibleD, libre: this.libreCm ?? 255,
      vitesse: (this.vitesseReelle ?? 0) * 100,
      rssi: -52 - 7 * Math.sin(this.t / 9) - Math.round(this.alea() * 3),
    }));
  }

  envoyerPoints() {
    if (!this.echos.length) return;
    const c = this.fenetre ? this.centreFenetre() : { x: 0, y: 0 };
    this.sortie(encoderPoints(this.echos.splice(0, 17).map((e) => ({ ...e, x: e.x - c.x * 1000, y: e.y - c.y * 1000 }))));
  }

  /** Envoie la carte : sans fenêtre, 8 lignes à tour de rôle ; avec, seulement ce qui a changé (les plus proches d'abord). */
  envoyerCarte() {
    const N = TAILLE_CARTE;
    if (!this.fenetre) {
      const nombre = 8;
      const lignes = [];
      for (let k = 0; k < nombre; k++) lignes.push(this.carte.subarray((this.ligneCarte + k) * N, (this.ligneCarte + k + 1) * N));
      this.sortie(encoderCarte(this.ligneCarte, lignes));
      this.ligneCarte = (this.ligneCarte + nombre) % N;
      return;
    }
    const ligne = (l) => this.carte.subarray(l * N, (l + 1) * N);
    const change = (l) => this.aRenvoyer.has(l) || ligne(l).some((v, i) => v !== this.envoye[l * N + i]);
    const lr = Math.min(N - 1, Math.max(0, this.caseY(this.y)));
    // la ligne qui a changé la plus proche du rover, puis ses voisines qui ont changé aussi (jusqu'à 8 consécutives)
    let depart = -1;
    for (let d = 0; d < N && depart < 0; d++) {
      for (const l of [lr - d, lr + d]) if (l >= 0 && l < N && change(l)) { depart = l; break; }
    }
    if (depart < 0) { // rien n'a changé : une ligne par seconde en fond, pour qu'une trame perdue ne laisse pas une ligne fausse
      this.cpt.fond = (this.cpt.fond ?? 0) + 0.1;
      if (this.cpt.fond < 1) return;
      this.cpt.fond = 0;
      depart = this.ligneFond; this.ligneFond = (this.ligneFond + 1) % N;
      this.aRenvoyer.add(depart);
    }
    let debut = depart;
    while (debut > 0 && depart - debut < 3 && change(debut - 1)) debut--;
    let fin = depart;
    while (fin < N - 1 && fin - debut < 7 && change(fin + 1)) fin++;
    const lignes = [];
    for (let l = debut; l <= fin; l++) { lignes.push(ligne(l)); this.envoye.set(ligne(l), l * N); this.aRenvoyer.delete(l); }
    this.sortie(encoderCarte(debut, lignes));
  }

  /** À la connexion du téléphone : identité, comportements, paramètres. */
  accueillir() {
    this.envoyerInfos();
    this.envoyerOrigine();
    this.renvoyerTout();
    Object.keys(this.params).forEach((n) => this.ligneP(n));
    this.cheminEnvoye = '';
    this.envoyerChemin();
    if (this.firmware === 'rust') {
      // rust100/src/systeme.rs:321-328 : renvoie le verdict mémorisé du dernier autotest
      for (const l of this.verdictAutotest.slice(-8)) this.evt(l);
    }
    this.evt('démo : rover simulé connecté');
  }
}
