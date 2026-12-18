// competition.js — compétition notée : vérifier le rover, lancer la mission (« mode competition … »), la suivre en direct.
// Le rover envoie des lignes « mission … » (et « modes », « materiel » en réponse à la vérification). Ce module les lit
// (fonctions pures), tient l'état de la mission et construit le panneau 🏁. Après le départ, aucune commande n'est envoyée
// sauf STOP (intervention : −20 points au cahier des charges). La logique (classe Competition) n'a pas de DOM : les tests
// avancent le temps à la main.

import { analyserCles, analyserLigne } from './protocole.js';
import { monterFeuilleScore } from './competition-score.js';
import { monterPreparation } from './competition-prep.js';

export const MODE_COMPETITION = 'competition';

/** Défauts du cahier : ligne droite (m), attente immobile (s), arrêt devant le 1er obstacle (m), arrêt final (m). */
// Mêmes défauts que le firmware : ligne visée à 2,985 m (milieu de la fenêtre 2,95-3,02 m du cahier), pause 10,25 s.
export const DEFAUTS_COMPETITION = { d1: 2.985, attente: 10.25, dist1: 0.3, dist2: 0.1 };

/** Ordre des étapes annoncées par le rover (« mission etape <nom> t=<s> [d=<m>] »). */
export const ETAPES = [
  'depart', 'ligne_droite', 'immobile', 'rotation', 'recherche1', 'obstacle1', 'arret1', 'arret1_ok',
  'demi_tour', 'recherche2', 'obstacle2', 'arret2', 'arret2_ok', 'final',
];

export const LIBELLES_ETAPES = {
  depart: 'Départ', ligne_droite: 'Ligne droite', immobile: 'Attente immobile', rotation: 'Rotation à gauche',
  recherche1: 'Recherche du 1er obstacle', obstacle1: '1er obstacle repéré', arret1: 'Approche du 1er obstacle',
  arret1_ok: 'Arrêt devant le 1er obstacle', demi_tour: 'Demi-tour', recherche2: 'Recherche du 2e obstacle',
  obstacle2: '2e obstacle repéré', arret2: 'Approche du 2e obstacle', arret2_ok: 'Arrêt devant le 2e obstacle',
  final: 'Position finale',
};

/**
 * Noms d'étapes du firmware Rust (navigateur `competition.rs`) ramenés aux étapes de la frise.
 * Le firmware Python et le rover simulé emploient directement les noms de ETAPES.
 */
export const ALIAS_ETAPES = {
  attente: 'depart', ligne: 'ligne_droite', pause: 'immobile', balayage: 'recherche1', viser: 'obstacle1',
  affine: 'obstacle1', approche1: 'arret1', stabilise: 'arret1_ok', balayage2: 'recherche2', viser2: 'obstacle2',
  approche2: 'arret2', arret: 'arret2_ok',
};

/** Le firmware Rust préfixe ses annonces par « evt » : on l'enlève avant de lire. */
export const sansPrefixe = (texte) => String(texte ?? '').trim().replace(/^evt\s+/, '');

/** Portée du sonar (m), comme dans l'état reçu du rover (255 cm). */
export const PORTEE_SONAR = 2.55;

const nombre = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/**
 * Lit une ligne « mission … » du rover.
 * Renvoie { genre: 'etape' | 'fin' | 'sonar' | 'mesure', … } ou null si la ligne n'est pas une ligne de mission reconnue.
 */
export function lireLigneMission(texte) {
  const t = sansPrefixe(texte);
  if (!/^mission\s/.test(t)) return null;
  const mots = t.split(/\s+/).slice(1);
  const reste = mots.slice(1);
  switch (mots[0]) {
    case 'etape': {
      const nom = ALIAS_ETAPES[reste[0]] ?? reste[0];
      if (!ETAPES.includes(nom)) return null;
      const cles = analyserCles(reste.slice(1).join(' '));
      return { genre: 'etape', nom, t: nombre(cles.t), d: nombre(cles.d) };
    }
    case 'fin': {
      // Python : « mission fin t=<s> ok|echec <motif> » ; Rust : « mission fin t=<s> d1=… » (fin normale, sans mot ok).
      const i = reste.findIndex((m) => m === 'ok' || m === 'echec');
      const cles = analyserCles((i < 0 ? reste : reste.slice(0, i)).join(' '));
      if (i < 0) return { genre: 'fin', t: nombre(cles.t), ok: true, motif: '' };
      return { genre: 'fin', t: nombre(cles.t), ok: reste[i] === 'ok', motif: reste.slice(i + 1).join(' ') };
    }
    case 'echec': {
      // Rust : « mission echec <raison> t=<s> ».
      const cles = analyserCles(reste.join(' '));
      const motif = reste.filter((m) => !m.includes('=')).join(' ');
      return { genre: 'fin', t: nombre(cles.t), ok: false, motif };
    }
    case 'sonar': {
      const cles = analyserCles(reste.join(' '));
      const a = nombre(cles.a);
      const d = nombre(cles.d);
      if (a === null || d === null) return null;
      return { genre: 'sonar', a, d };
    }
    case 'mesure': {
      const type = reste[0];
      if (!['ligne', 'rotation', 'demi_tour', 'immobile', 'arret1', 'arret2'].includes(type)) return null;
      return { genre: 'mesure', type, valeurs: analyserCles(reste.slice(1).join(' ')) };
    }
    default: return null;
  }
}

/** « 12,3 s » ; au-delà de la minute : « 1 min 05,2 s ». */
export function formaterDuree(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1).replace('.', ',')} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${(s - m * 60).toFixed(1).padStart(4, '0').replace('.', ',')} s`;
}

/** Tracé polaire du sonar : rover au centre, 0° = devant, angles positifs à droite. d = 0 : rien vu (tracé au bord). */
export function tracePolaire(sonar, rayon = 100) {
  return [...sonar.entries()]
    .sort((p, q) => p[0] - q[0])
    .map(([a, d]) => {
      const r = d > 0 ? (Math.min(d, PORTEE_SONAR) / PORTEE_SONAR) * rayon : rayon;
      const rad = (a * Math.PI) / 180;
      return { a, d, echo: d > 0, x: r * Math.sin(rad), y: -r * Math.cos(rad) };
    });
}

/** Contrôle la saisie de départ et construit la commande « mode competition … ». */
export function preparerDepart({ d1, attente, dist1, dist2, vitesse = '' } = {}) {
  const lire = (x) => (String(x ?? '').trim() === '' ? NaN : Number(String(x).trim().replace(',', '.')));
  const valeurs = { d1: lire(d1), attente: lire(attente), dist1: lire(dist1), dist2: lire(dist2) };
  const bornes = {
    d1: ['distance de la ligne droite', 0.1, 10, 'm'],
    attente: ['attente immobile', 0.5, 60, 's'],
    dist1: ['arrêt devant le 1er obstacle', 0.1, 2, 'm'],
    dist2: ['arrêt final', 0.02, 1, 'm'],
  };
  for (const [cle, [nom, min, max, unite]] of Object.entries(bornes)) {
    const v = valeurs[cle];
    if (!(v >= min && v <= max)) return { ok: false, raison: `${nom} : entre ${min} et ${max} ${unite}` };
  }
  let v = null;
  if (String(vitesse ?? '').trim() !== '') {
    v = lire(vitesse);
    if (!(v >= 0.05 && v <= 1.2)) return { ok: false, raison: 'vitesse : entre 0,05 et 1,20 m/s (vide = vitesse du rover)' };
  }
  const params = { ...valeurs, vitesse: v };
  const texte = `mode ${MODE_COMPETITION} ${valeurs.d1.toFixed(3)} ${valeurs.attente.toFixed(2)} `
    + `${valeurs.dist1.toFixed(2)} ${valeurs.dist2.toFixed(2)}${v === null ? '' : ` ${v.toFixed(2)}`}`;
  return { ok: true, params, texte };
}

/** Bilan de la vérification : mode présent, pilote et centrale sans erreur. Un élément sans réponse compte comme échec. */
export function verifierRover({ modes = null, materiel = null } = {}) {
  const lignes = [];
  if (modes === null) {
    lignes.push({ nom: 'Mode compétition', ok: false, detail: 'pas de réponse à « infos »' });
  } else {
    const ok = modes.includes(MODE_COMPETITION);
    lignes.push({ nom: 'Mode compétition', ok, detail: ok ? 'présent' : 'absent : le firmware ne sait pas lancer la mission' });
  }
  if (materiel === null) {
    lignes.push({ nom: 'Pilote des moteurs', ok: false, detail: 'pas de réponse à « materiel »' });
    lignes.push({ nom: 'Centrale inertielle', ok: false, detail: 'pas de réponse à « materiel »' });
  } else {
    const drv = Number(materiel.err_driver);
    const cen = Number(materiel.err_centrale);
    lignes.push({ nom: 'Pilote des moteurs', ok: drv === 0, detail: `erreurs : ${Number.isFinite(drv) ? drv : '?'}` });
    lignes.push({ nom: 'Centrale inertielle', ok: cen === 0, detail: `erreurs : ${Number.isFinite(cen) ? cen : '?'}` });
  }
  return { ok: lignes.every((l) => l.ok), lignes };
}

/** État de la mission, alimenté par les lignes du rover. Les temps « t » sont ceux du rover (s), tMs celui de l'appli. */
export class Mission {
  constructor() { this.reinitialiser(); }

  reinitialiser() {
    this.etat = 'vide'; // vide | en_cours | ok | echec
    this.depart = null; // ms, horloge de l'appli
    this.etapes = new Map(); // nom -> { t, d, tMs }
    this.sonar = new Map(); // angle (°) -> distance (m), 0 = rien vu
    this.mesures = {}; // type -> valeurs
    this.fin = null; // { t, ok, motif, tMs }
  }

  demarrer(tMs) {
    this.reinitialiser();
    this.etat = 'en_cours';
    this.depart = tMs;
  }

  /** Traite une ligne. Renvoie true si l'état a changé. */
  ligne(texte, tMs) {
    const l = lireLigneMission(texte);
    if (!l) return false;
    if (l.genre === 'etape') {
      if (l.nom === 'depart' && this.etat !== 'en_cours') this.demarrer(tMs);
      if (this.etat !== 'en_cours' || this.etapes.has(l.nom)) return false;
      this.etapes.set(l.nom, { t: l.t, d: l.d, tMs });
      return true;
    }
    if (l.genre === 'fin') {
      if (this.etat !== 'en_cours') return false;
      this.fin = { t: l.t, ok: l.ok, motif: l.motif, tMs };
      this.etat = l.ok ? 'ok' : 'echec';
      return true;
    }
    if (l.genre === 'sonar') {
      this.sonar.set(l.a, l.d);
      return true;
    }
    this.mesures[l.type] = { ...l.valeurs };
    return true;
  }

  /** Durée de la mission (ms) : figée à la fin, sinon jusqu'à tMs. null avant le départ. */
  duree(tMs) {
    if (this.depart === null) return null;
    return (this.fin ? this.fin.tMs : tMs) - this.depart;
  }

  /** Frise : une entrée par étape, dans l'ordre, avec son statut (fait, en_cours, avenir). */
  frise() {
    let enCours = this.etat === 'en_cours';
    return ETAPES.map((nom) => {
      const e = this.etapes.get(nom);
      let statut = e ? 'fait' : 'avenir';
      if (!e && enCours) { statut = 'en_cours'; enCours = false; }
      return { nom, libelle: LIBELLES_ETAPES[nom], statut, t: e?.t ?? null, d: e?.d ?? null };
    });
  }
}

/**
 * Pilote la compétition : vérification, compte à rebours de départ, STOP, réception des lignes.
 * Dépendances injectées : envoyer(texte) -> bool (refuse si la liaison est coupée ou en urgence),
 * arreter() -> bool (STOP direct, ne passe pas par le blocage d'urgence), horloge, planifier/annulerPlanif.
 */
export class Competition {
  constructor({
    horloge = () => performance.now(),
    planifier = (fn, ms) => setTimeout(fn, ms),
    annulerPlanif = (id) => clearTimeout(id),
    envoyer = () => false,
    arreter = () => false,
    surChangement = () => {},
  } = {}) {
    Object.assign(this, { horloge, planifier, annulerPlanif, envoyer, arreter, surChangement });
    this.mission = new Mission();
    this.compte = null; // { n, id } pendant le compte à rebours
    this.parametres = null; // saisie validée, pour la commande de départ
    this.verif = null; // { modes, materiel, id } pendant une vérification
    this.resultatVerif = null; // dernier bilan de vérification
    this.intervention = false; // STOP pendant la mission (−20 points)
    this.message = '';
    this.abonnes = [];
  }

  /** Un écouteur reçoit toutes les lignes texte du rover (l'atelier de préparation s'y abonne). */
  abonner(fonction) { this.abonnes.push(fonction); }

  /** Toutes les lignes texte du rover passent ici. */
  recevoirLigne(texte) {
    const t = String(texte ?? '');
    for (const f of this.abonnes) f(t);
    if (sansPrefixe(t).startsWith('mission ')) {
      if (this.mission.ligne(t, this.horloge())) this.surChangement();
      return;
    }
    if (!this.verif) return;
    const l = analyserLigne(t);
    if (l.genre === 'modes') this.verif.modes = l.modes;
    else if (l.genre === 'materiel') this.verif.materiel = l.valeurs;
    else return;
    if (this.verif.modes !== null && this.verif.materiel !== null) this._finVerif();
  }

  /** Lance la vérification : « infos » et « materiel » (lecture seule), bilan à la réponse ou au délai. */
  verifier() {
    if (this.occupe()) return { ok: false, raison: 'mission en cours : pas de vérification' };
    this.verif = { modes: null, materiel: null, id: null };
    // Le délai d'abord : une réponse synchrone peut terminer la vérification pendant l'envoi.
    this.verif.id = this.planifier(() => this._finVerif(), 3000);
    const ok1 = this.envoyer('infos');
    const ok2 = ok1 && this.envoyer('materiel');
    if (!ok2) {
      if (this.verif) this.annulerPlanif(this.verif.id);
      this.verif = null;
      this.message = 'Vérification impossible : liaison coupée ou arrêt d’urgence actif.';
      this.surChangement();
      return { ok: false, raison: this.message };
    }
    this.message = 'Vérification en cours…';
    this.surChangement();
    return { ok: true };
  }

  _finVerif() {
    if (!this.verif) return;
    this.annulerPlanif(this.verif.id);
    this.resultatVerif = verifierRover(this.verif);
    this.verif = null;
    this.message = this.resultatVerif.ok ? 'Rover prêt pour la compétition.' : 'Rover pas prêt : voir la liste ci-dessous.';
    this.surChangement();
  }

  /** Départ : valide la saisie, puis compte à rebours 3-2-1 et UNE commande. */
  depart(saisie) {
    if (this.occupe()) return { ok: false, raison: 'une mission est déjà en cours' };
    const pr = preparerDepart(saisie);
    if (!pr.ok) {
      this.message = `Départ refusé : ${pr.raison}`;
      this.surChangement();
      return pr;
    }
    this.parametres = { ...pr.params, texte: pr.texte };
    this.compte = { n: 3, id: null };
    this._compte();
    return { ok: true };
  }

  _compte() {
    if (!this.compte) return;
    if (this.compte.n === 0) { this._lancer(); return; }
    this.message = `Départ dans ${this.compte.n}…`;
    this.compte.n -= 1;
    this.compte.id = this.planifier(() => this._compte(), 1000);
    this.surChangement();
  }

  _lancer() {
    this.compte = null;
    // La mission démarre AVANT l'envoi : une réponse synchrone (« mission etape depart ») doit être gardée.
    this.mission.demarrer(this.horloge());
    if (!this.envoyer(this.parametres.texte)) {
      this.mission.reinitialiser();
      this.message = 'Départ non envoyé : liaison coupée ou arrêt d’urgence actif.';
      this.surChangement();
      return;
    }
    this.intervention = false;
    this.message = 'Départ envoyé. Plus aucune commande : seul STOP reste possible.';
    this.surChangement();
  }

  /** Annule un départ encore en compte à rebours (rien n'a été envoyé). */
  annulerCompte() {
    if (!this.compte) return;
    this.annulerPlanif(this.compte.id);
    this.compte = null;
    this.message = 'Départ annulé avant l’envoi.';
    this.surChangement();
  }

  /** STOP : toujours envoyé. Pendant la mission, compte comme intervention (−20 points). */
  stop() {
    const etaitEnCours = this.mission.etat === 'en_cours';
    if (this.compte) this.annulerCompte();
    this.arreter();
    if (etaitEnCours) this.intervention = true;
    this.message = etaitEnCours
      ? 'STOP envoyé : intervention comptée (−20 points).'
      : 'STOP envoyé.';
    this.surChangement();
  }

  occupe() { return this.mission.etat === 'en_cours' || this.compte !== null; }
}

/** Panneau 🏁 : bouton à côté de l'ancre et dialogue (formulaire, vérification, départ, suivi, STOP). */
export function monterCompetition(doc, { competition, ancre, surMessage = () => {}, prep = {} }) {
  const d = DEFAUTS_COMPETITION;
  const dlg = doc.createElement('dialog');
  dlg.className = 'feuille cp';
  dlg.id = 'dlg-competition';
  dlg.setAttribute('aria-labelledby', 'cp-titre');
  dlg.innerHTML = `
    <div class="feuille-tete"><h2 id="cp-titre">Compétition</h2><button type="button" class="bouton" id="cp-fermer">Fermer</button></div>
    <nav class="cp-onglets" role="tablist" aria-label="Sections de la compétition">
      <button type="button" role="tab" class="cp-onglet on" id="cp-t-mission" aria-controls="cp-p-mission" aria-selected="true">Mission</button>
      <button type="button" role="tab" class="cp-onglet" id="cp-t-score" aria-controls="cp-p-score" aria-selected="false">Feuille de score</button>
      <button type="button" role="tab" class="cp-onglet" id="cp-t-prep" aria-controls="cp-p-prep" aria-selected="false">Préparation (§7)</button>
    </nav>
    <div id="cp-p-mission" role="tabpanel" aria-labelledby="cp-t-mission">
    <p class="aide"><strong>Le jour de l'épreuve, le rover part seul :</strong> sans téléphone ni Bluetooth, par un clic sur le bouton BOOTSEL de la carte. Ce panneau sert aux essais : vérifiez le rover, puis lancez une seule fois. Après le départ, seul STOP reste possible.</p>
    <form class="cp-form" id="cp-form" autocomplete="off">
      <label>Ligne droite (m)<input id="cp-d1" type="number" inputmode="decimal" step="0.005" min="0.1" max="10" value="${d.d1.toFixed(3)}"></label>
      <label>Attente immobile (s)<input id="cp-attente" type="number" inputmode="decimal" step="0.05" min="0.5" max="60" value="${d.attente.toFixed(2)}"></label>
      <label>Arrêt devant le 1er obstacle (m)<input id="cp-dist1" type="number" inputmode="decimal" step="0.01" min="0.1" max="2" value="${d.dist1.toFixed(2)}"></label>
      <label>Arrêt final devant le 2e obstacle (m)<input id="cp-dist2" type="number" inputmode="decimal" step="0.01" min="0.02" max="1" value="${d.dist2.toFixed(2)}"></label>
      <label>Vitesse (m/s, vide = vitesse du rover)<input id="cp-vitesse" type="number" inputmode="decimal" step="0.05" min="0.05" max="1.2" placeholder="défaut du rover"></label>
    </form>
    <div class="rangee-boutons">
      <button type="button" class="bouton" id="cp-verifier">Vérifier le rover</button>
      <button type="button" class="bouton plein" id="cp-depart">Départ</button>
    </div>
    <p class="aide" id="cp-message" role="status" aria-live="polite"></p>
    <ul class="cp-verif" id="cp-verif" aria-label="Résultat de la vérification"></ul>
    <section class="cp-suivi" aria-labelledby="cp-suivi-titre">
      <h3 id="cp-suivi-titre">Suivi en direct</h3>
      <p class="cp-chrono" id="cp-chrono" aria-live="off">—</p>
      <p class="aide" id="cp-statut"></p>
      <ol class="cp-frise" id="cp-frise"></ol>
      <svg class="cp-polaire" id="cp-polaire" viewBox="-110 -110 220 120" role="img" aria-label="Balayage du sonar, de −60° à +60°"></svg>
      <dl class="cp-mesures" id="cp-mesures"></dl>
    </section>
    </div>
    <div id="cp-p-score" role="tabpanel" aria-labelledby="cp-t-score" hidden></div>
    <div id="cp-p-prep" role="tabpanel" aria-labelledby="cp-t-prep" hidden></div>
    <button type="button" class="bouton danger-bouton cp-stop" id="cp-stop">STOP · intervention : −20 pts</button>`;
  doc.body.append(dlg);
  const $ = (s) => dlg.querySelector(s);
  const m = competition.mission;
  let feuille = null; // feuille de score (competition-score.js), créée plus bas

  const rendre = () => {
    const occupe = competition.occupe();
    for (const id of ['#cp-d1', '#cp-attente', '#cp-dist1', '#cp-dist2', '#cp-vitesse', '#cp-depart', '#cp-verifier']) $(id).disabled = occupe;
    // STOP seulement pendant le compte à rebours et la mission (après la fin, il n'arrêterait plus rien).
    $('#cp-stop').style.display = occupe || m.etat === 'en_cours' ? '' : 'none';
    $('#cp-message').textContent = competition.message;
    feuille?.repere(m);
    const dur = m.duree(competition.horloge());
    $('#cp-chrono').textContent = formaterDuree(dur);
    $('#cp-statut').textContent = m.etat === 'en_cours' ? 'Mission en cours'
      : m.etat === 'ok' ? `Mission réussie (${m.fin.motif || 'parcours terminé'})`
        : m.etat === 'echec' ? `Échec : ${m.fin.motif || 'raison inconnue'}`
          : 'Aucune mission lancée.';
    const frise = $('#cp-frise');
    frise.textContent = '';
    for (const e of m.frise()) {
      const li = doc.createElement('li');
      li.className = `cp-etape cp-${e.statut}`;
      const nom = doc.createElement('span');
      nom.textContent = e.libelle;
      const detail = doc.createElement('span');
      detail.className = 'cp-temps chiffres';
      detail.textContent = [e.t === null ? '' : `${e.t.toFixed(1).replace('.', ',')} s`, e.d === null ? '' : `${e.d.toFixed(2).replace('.', ',')} m`]
        .filter(Boolean).join(' · ');
      li.append(nom, detail);
      frise.append(li);
    }
    const pts = tracePolaire(m.sonar).map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const echos = tracePolaire(m.sonar).filter((p) => p.echo)
      .map((p) => `<circle class="cp-echo" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3"/>`).join('');
    $('#cp-polaire').innerHTML = `
      <g class="cp-grille"><circle r="50"/><circle r="100"/><line x1="0" y1="0" x2="-58" y2="-100"/><line x1="0" y1="0" x2="58" y2="-100"/><line x1="0" y1="0" x2="0" y2="-100"/></g>
      ${pts ? `<polyline class="cp-balayage" points="${pts}"/>` : ''}${echos}
      <circle class="cp-rover" r="5" cx="0" cy="0"/>`;
    const mesures = $('#cp-mesures');
    mesures.textContent = '';
    const fr = (n, k) => Number(n).toFixed(k).replace('.', ',');
    const lignes = [
      ['Ligne droite', m.mesures.ligne && `${fr(m.mesures.ligne.d, 2)} m, dérive ${fr(m.mesures.ligne.lat * 100, 1)} cm, cap ${fr(m.mesures.ligne.cap, 1)}°`],
      ['Arrêt immobile', m.mesures.immobile && `${fr(m.mesures.immobile.duree, 1)} s, dérive ${fr(m.mesures.immobile.derive * 100, 1)} cm`],
      ['Rotation', m.mesures.rotation && `${fr(m.mesures.rotation.a, 1)}°`],
      ['Demi-tour', m.mesures.demi_tour && `${fr(m.mesures.demi_tour.a, 1)}°`],
    ];
    for (const [nom, valeur] of lignes) {
      const dt = doc.createElement('dt'); dt.textContent = nom;
      const dd = doc.createElement('dd'); dd.textContent = valeur || 'pas encore mesuré';
      mesures.append(dt, dd);
    }
    const verif = $('#cp-verif');
    verif.textContent = '';
    for (const l of competition.resultatVerif?.lignes ?? []) {
      const li = doc.createElement('li');
      li.className = l.ok ? 'ok' : 'ko';
      li.textContent = `${l.ok ? '✓' : '✗'} ${l.nom} : ${l.detail}`;
      verif.append(li);
    }
  };
  competition.surChangement = rendre;

  $('#cp-fermer').addEventListener('click', () => dlg.close());
  $('#cp-verifier').addEventListener('click', () => {
    const r = competition.verifier();
    if (!r.ok) surMessage(r.raison);
  });
  $('#cp-depart').addEventListener('click', () => {
    const r = competition.depart({
      d1: $('#cp-d1').value, attente: $('#cp-attente').value, dist1: $('#cp-dist1').value,
      dist2: $('#cp-dist2').value, vitesse: $('#cp-vitesse').value,
    });
    if (!r.ok) surMessage(r.raison);
    rendre();
  });
  $('#cp-stop').addEventListener('click', () => competition.stop());

  // Onglets : Mission (suivi) et Feuille de score. Le STOP reste visible dans les deux.
  const onglets = { 'cp-t-mission': 'cp-p-mission', 'cp-t-score': 'cp-p-score', 'cp-t-prep': 'cp-p-prep' };
  for (const [idOnglet, idPanneau] of Object.entries(onglets)) {
    dlg.querySelector(`#${idOnglet}`).addEventListener('click', () => {
      for (const [i, p] of Object.entries(onglets)) {
        const actif = i === idOnglet;
        dlg.querySelector(`#${i}`).setAttribute('aria-selected', String(actif));
        dlg.querySelector(`#${i}`).classList.toggle('on', actif);
        dlg.querySelector(`#${p}`).hidden = !actif;
      }
      feuille?.repere(m);
    });
  }
  feuille = monterFeuilleScore(dlg.querySelector('#cp-p-score'), { competition, surMessage });
  monterPreparation(dlg.querySelector('#cp-p-prep'), { competition, surMessage, ...prep });

  const bouton = doc.createElement('button');
  bouton.type = 'button';
  bouton.id = 'btn-competition';
  bouton.textContent = '🏁';
  bouton.title = 'Compétition : vérifier, lancer et suivre la mission notée';
  bouton.setAttribute('aria-label', 'Compétition');
  bouton.addEventListener('click', () => { rendre(); dlg.showModal(); });
  ancre.after(bouton);
  // Le chronomètre et le compte à rebours se rafraîchissent pendant que le panneau est ouvert.
  setInterval(() => { if (dlg.open) rendre(); }, 200);
  rendre();
  return { dlg, bouton, rendre };
}
