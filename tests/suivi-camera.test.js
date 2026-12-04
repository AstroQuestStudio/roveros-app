// Suivi caméra : fonctions pures, état de la personne suivie, contrôleur (sécurités), détecteur simulé, trame T_SUIVI.
// Aucun réseau, aucune caméra : TensorFlow.js et le flux vidéo sont remplacés par des faux.
import test from 'node:test';
import assert from 'node:assert/strict';
import { angleDepuisImage, distanceDepuisBoite, choisirCible, commandeSuivi, SuiviPersonne, ControleSuivi, DetecteurPersonne, PERTE_COMMANDE_NULLE_MS } from '../js/suivi-camera.js';
import { T_SUIVI, SUIVI, encoderDistanceSuivi, decoderDistanceSuivi, autoriserVersRover } from '../js/relais-regles.js';
import { Relais } from '../js/relais.js';
import { Pilote } from '../js/manettes.js';
import { T } from '../js/protocole.js';

const proche = (a, b, tol = 0.01) => assert.ok(Math.abs(a - b) <= tol, `attendu ${b} ± ${tol}, obtenu ${a}`);
const personne = (x, y, w, h) => ({ class: 'person', bbox: [x, y, w, h], score: 0.9 });
// « instantané » : dt grand pour que le lissage prenne la valeur cible telle quelle
const instant = (o) => commandeSuivi({ precedent: { x: 0, y: 0, w: 0 }, dt: 1000, ...o });

// ---------- angle et distance ----------

test('angle : au centre 0°, au bord droit la moitié du champ, à 3/4 de l\'image environ 19,3°', () => {
  assert.equal(angleDepuisImage(160, 320, 70), 0);
  proche(angleDepuisImage(320, 320, 70), 35, 1e-9);
  proche(angleDepuisImage(0, 320, 70), -35, 1e-9);
  proche(angleDepuisImage(240, 320, 70), 19.29, 0.05);
  assert.equal(angleDepuisImage(10, 0, 70), 0, 'image sans largeur : pas d\'angle');
});

test('distance : H = 240, h = 120, champ vertical 55° -> 1,7·240 / (2·tan 27,5°·120) ≈ 3,27 m', () => {
  const r = distanceDepuisBoite(120, 240, 55, 1.7);
  proche(r.distance, 3.27, 0.01);
  assert.equal(r.coupee, false);
});

test('distance : boîte qui touche le bas de l\'image -> « au plus » (coupee = true)', () => {
  const r = distanceDepuisBoite(120, 240, 55, 1.7, { toucheBasDeImage: true });
  proche(r.distance, 3.27, 0.01);
  assert.equal(r.coupee, true);
});

test('distance : boîte invalide -> pas de distance (null), jamais Infinity', () => {
  assert.equal(distanceDepuisBoite(0, 240).distance, null);
  assert.equal(distanceDepuisBoite(NaN, 240).distance, null);
});

// ---------- choix de la personne ----------

test('cible : seules les personnes comptent', () => {
  const chaise = { class: 'chair', bbox: [0, 0, 300, 300] };
  assert.equal(choisirCible([chaise], null, 100), null);
  assert.equal(choisirCible([chaise, personne(10, 10, 20, 40)], null, 100).class, 'person');
});

test('cible : sans cible précédente, la plus grande ; à surface égale, la plus centrée', () => {
  const petite = personne(10, 10, 30, 60);
  const grande = personne(200, 10, 100, 200);
  assert.equal(choisirCible([petite, grande], null, 100, 320), grande);
  const gauche = personne(0, 10, 60, 120);
  const centre = personne(130, 10, 60, 120);
  assert.equal(choisirCible([gauche, centre], null, 100, 320), centre);
});

test('cible : deux personnes, on garde celle déjà suivie (continuité) même si l\'autre est plus grande', () => {
  const suivie = personne(100, 20, 50, 100); // centre (125, 70)
  const autre = personne(200, 0, 120, 200); // plus grande, centre (260, 100)
  const avant = { x: 128, y: 72 };
  assert.equal(choisirCible([autre, suivie], avant, 80, 320), suivie);
});

test('cible : si la personne suivie a trop bougé (saut trop grand), on repart sur la plus grande', () => {
  const loin = personne(0, 0, 20, 40);
  const grande = personne(200, 0, 100, 200);
  assert.equal(choisirCible([loin, grande], { x: 160, y: 120 }, 50, 320), grande);
});

// ---------- commande ----------

test('commande : zone morte de rotation (4°) puis rotation pleine à 30°, signe = côté', () => {
  assert.equal(instant({ angle: 2, distance: 1 }).w, 0);
  assert.equal(instant({ angle: 30, distance: 1 }).w, 1);
  assert.equal(instant({ angle: 60, distance: 1 }).w, 1, 'borné à 1');
  proche(instant({ angle: -17, distance: 1 }).w, -13 / 26, 1e-9);
});

test('commande : zone morte de distance (0,10 m) autour de la cible', () => {
  assert.equal(instant({ angle: 0, distance: 1.05 }).y, 0);
  assert.equal(instant({ angle: 0, distance: 0.95 }).y, 0);
});

test('commande : avance proportionnelle à l\'écart, recul jamais au-delà de 40 % de vMax', () => {
  proche(instant({ angle: 0, distance: 2.0 }).y, 0.9, 1e-9);
  assert.equal(instant({ angle: 0, distance: 0.5 }).y, -0.4, 'recul plafonné à 40 %');
  assert.equal(instant({ angle: 0, distance: 0 }).y, -0.4, 'recul plafonné même très près');
  assert.ok(instant({ angle: 0, distance: 0.5 }).y > -1 && instant({ angle: 0, distance: 0.5 }).y < 0, 'recul plus lent que l\'avance');
});

test('commande : distance « au plus » (coupée) : jamais d\'avance, seul un recul sûr', () => {
  assert.equal(commandeSuivi({ distance: 3, coupee: true, precedent: null, dt: 1000 }).y, 0);
  assert.equal(commandeSuivi({ distance: 0.5, coupee: true, precedent: null, dt: 1000 }).y, -0.4);
});

test('commande : distance nulle ou absente -> rien à faire (y = 0)', () => {
  assert.equal(instant({ angle: 0, distance: null }).y, 0);
  assert.equal(instant({ angle: 0, distance: NaN }).y, 0);
});

test('commande : plafond du cran choisi (proportionnel, les rapports sont gardés)', () => {
  // cran lent (0,15 m/s) : la commande 0,9 × vMax (0,6) vaut 3,6 cran -> écrêtée, rotation gardée au même rapport
  const c = commandeSuivi({ angle: 30, distance: 1.5, vMax: 0.6, vCran: 0.15, precedent: null, dt: 1000 });
  proche(c.y, 0.4, 1e-9);
  assert.equal(c.w, 1);
  // cran 1,0 m/s : le suivi ne va qu'à vMax, soit 60 % du cran
  proche(commandeSuivi({ angle: 0, distance: 2, vMax: 0.6, vCran: 1.0, precedent: null, dt: 1000 }).y, 0.54, 1e-9);
});

test('commande : lissage passe-bas (une seule étape donne une part de la cible) puis convergence', () => {
  const une = commandeSuivi({ angle: 0, distance: 2, precedent: { x: 0, y: 0, w: 0 }, dt: 0.1 });
  proche(une.y, 0.9 * (1 - Math.exp(-1 / 3)), 0.01);
  let c = { x: 0, y: 0, w: 0 };
  for (let i = 0; i < 60; i++) c = commandeSuivi({ angle: 0, distance: 2, precedent: c, dt: 0.1 });
  proche(c.y, 0.9, 0.01);
});

test('commande : une cible nulle finit exactement à 0 (la zone morte passe avant le filtre)', () => {
  const c = commandeSuivi({ angle: 0, distance: 1, precedent: { x: 0, y: 0.01, w: -0.01 }, dt: 0.1 });
  assert.equal(c.y, 0);
  assert.equal(c.w, 0);
  assert.equal(c.x, 0, 'pas de latéral');
});

test('commande : jamais hors de [−1, 1]', () => {
  for (const a of [-90, -30, 0, 30, 90]) for (const d of [0, 0.5, 1, 3, 10]) {
    const c = commandeSuivi({ angle: a, distance: d, vCran: 0.05, precedent: { x: 0, y: 1, w: 1 }, dt: 5 });
    for (const k of ['x', 'y', 'w']) assert.ok(c[k] >= -1 && c[k] <= 1, `${k} = ${c[k]}`);
  }
});

// ---------- état de la personne suivie ----------

test('état : une personne détectée donne une commande ; sans personne, perte à 1,0 s puis rien', () => {
  const s = new SuiviPersonne();
  s.demarrer(0);
  const cmd = s.observer({ detections: [personne(100, 50, 60, 180)], largeur: 320, hauteur: 240, t: 100 });
  assert.ok(cmd && cmd.y > 0, 'loin : on avance');
  assert.ok(cmd.w < 0, 'à gauche : on tourne à gauche');
  assert.equal(s.etat, 'suit');
  assert.equal(s.mettreAJour(800), null, '700 ms sans personne : on ne fait encore rien');
  assert.deepEqual(s.mettreAJour(1150), { x: 0, y: 0, w: 0 }, 'après 1,0 s : commande nulle');
  assert.equal(s.etat, 'perdue');
  assert.equal(s.mettreAJour(1300), null, 'la commande nulle n\'est envoyée qu\'une fois');
  assert.equal(s.mettreAJour(2000), null, 'après 1,5 s : toujours rien envoyé');
});

test('état : la personne revient -> reprise de la commande', () => {
  const s = new SuiviPersonne();
  s.demarrer(0);
  s.observer({ detections: [personne(100, 50, 60, 180)], largeur: 320, hauteur: 240, t: 100 });
  s.mettreAJour(1500);
  const cmd = s.observer({ detections: [personne(150, 50, 60, 180)], largeur: 320, hauteur: 240, t: 1600 });
  assert.ok(cmd);
  assert.equal(s.etat, 'suit');
});

test('état : une personne au bas de l\'image (coupée) ne fait jamais avancer', () => {
  const s = new SuiviPersonne();
  s.demarrer(0);
  // boîte qui touche le bas : la distance estimée est « au plus », donc pas d'avance même si elle paraît lointaine
  const cmd = s.observer({ detections: [personne(100, 100, 60, 140)], largeur: 320, hauteur: 240, t: 50 });
  assert.equal(cmd.y, 0);
});

test('état : arrêté -> rien ne sort', () => {
  const s = new SuiviPersonne();
  assert.equal(s.observer({ detections: [personne(100, 50, 60, 180)], largeur: 320, hauteur: 240, t: 1 }), null);
  assert.equal(s.mettreAJour(10_000), null);
});

test('état : la distance cible est bornée (0,3 à 5 m)', () => {
  const s = new SuiviPersonne();
  s.fixerDistance(99);
  assert.equal(s.distanceCible, 5);
  s.fixerDistance(0.01);
  assert.equal(s.distanceCible, 0.3);
  s.fixerDistance(NaN);
  assert.equal(s.distanceCible, 0.3, 'valeur absurde ignorée');
});

// ---------- contrôleur : sécurités ----------

function montage({ echec = false, urgence = false, liaison = true, video = {}, cran = 0.6 } = {}) {
  const envois = [];
  const msgs = [];
  const etat = { t: 100, urgence, liaison, stops: 0 };
  const pilote = { monde: true, maj(nom, v) { envois.push({ nom, v }); } };
  const detecteur = {
    surDetections: null,
    demarres: 0,
    arrets: 0,
    async demarrer() { this.demarres++; if (echec) throw new Error('réseau coupé'); },
    arreter() { this.arrets++; },
  };
  const c = new ControleSuivi({
    pilote,
    envoyerStop: () => { etat.stops++; },
    liaisonOk: () => etat.liaison,
    urgence: () => etat.urgence,
    vitesseCran: () => cran,
    detecteur,
    videoEmetteur: () => video,
    messages: (m) => msgs.push(m),
    horloge: () => etat.t,
    minuterie: false,
  });
  const derniere = () => envois.filter((e) => e.nom === 'suivi').at(-1)?.v;
  return { c, envois, msgs, etat, pilote, detecteur, derniere };
}

test('contrôleur : désactivé par défaut, activation refusée si arrêt d\'urgence ou liaison coupée', async () => {
  const a = montage({ urgence: true });
  assert.equal(a.c.actif, false);
  assert.equal(await a.c.activer(), false);
  assert.equal(a.detecteur.demarres, 0, 'le modèle n\'est même pas chargé');
  const b = montage({ liaison: false });
  assert.equal(await b.c.activer(), false);
  assert.match(b.msgs.at(-1), /Connectez/);
});

test('contrôleur : activation -> repère du rover forcé, la personne fait avancer la source « suivi »', async () => {
  const m = montage();
  assert.equal(await m.c.activer(), true);
  assert.equal(m.pilote.monde, false, 'pas de repère du monde pendant le suivi');
  m.detecteur.surDetections({ detections: [personne(100, 50, 60, 180)], largeur: 320, hauteur: 240, t: 200 });
  const v = m.derniere();
  assert.ok(v.y > 0 && v.y <= 1);
  assert.equal(m.c.suivi.vCran, 0.6);
});

test('contrôleur : personne perdue -> commande nulle à 1,0 s ; rien de plus ensuite', async () => {
  const m = montage();
  await m.c.activer();
  m.detecteur.surDetections({ detections: [personne(100, 50, 60, 180)], largeur: 320, hauteur: 240, t: 200 });
  m.etat.t = 500; m.c.tick();
  assert.notDeepEqual(m.derniere(), { x: 0, y: 0, w: 0 }, 'pas encore perdue');
  m.etat.t = 200 + PERTE_COMMANDE_NULLE_MS + 50; m.c.tick();
  assert.deepEqual(m.derniere(), { x: 0, y: 0, w: 0 });
  const n = m.envois.length;
  m.etat.t = 2000; m.c.tick();
  assert.equal(m.envois.length, n, 'après 1,5 s : plus rien n\'est envoyé');
  assert.equal(m.c.actif, true, 'le suivi reste prêt à reprendre');
});

test('contrôleur : arrêt d\'urgence ou obstacle en cours de suivi -> désactivation, STOP, repère rétabli', async () => {
  const m = montage();
  await m.c.activer();
  m.detecteur.surDetections({ detections: [personne(100, 50, 60, 180)], largeur: 320, hauteur: 240, t: 200 });
  m.etat.urgence = true;
  m.c.tick(100);
  assert.equal(m.c.actif, false);
  assert.deepEqual(m.derniere(), { x: 0, y: 0, w: 0 });
  assert.equal(m.pilote.monde, true, 'repère du monde rétabli');
  assert.equal(m.detecteur.arrets >= 1, true);
});

test('contrôleur : liaison avec le rover perdue -> désactivation immédiate', async () => {
  const m = montage();
  await m.c.activer();
  m.etat.liaison = false;
  m.c.tick(100);
  assert.equal(m.c.actif, false);
  assert.ok(m.msgs.some((t) => /liaison/.test(t)));
});

test('contrôleur : désactivation par l\'utilisateur -> STOP seulement si le rover roulait', async () => {
  const m = montage();
  await m.c.activer();
  m.c.desactiver('test');
  assert.equal(m.etat.stops, 0, 'rien ne roulait : pas de STOP envoyé');
  await m.c.activer();
  m.detecteur.surDetections({ detections: [personne(100, 50, 60, 180)], largeur: 320, hauteur: 240, t: 200 });
  m.c.desactiver('test');
  assert.equal(m.etat.stops, 1, 'le rover roulait : STOP immédiat');
  assert.deepEqual(m.derniere(), { x: 0, y: 0, w: 0 });
});

test('contrôleur : chargement du modèle impossible (hors ligne) -> message clair, suivi désactivé', async () => {
  const m = montage({ echec: true });
  assert.equal(await m.c.activer(), false);
  assert.equal(m.c.actif, false);
  assert.match(m.msgs.at(-1), /réseau coupé/);
});

test('contrôleur : basculer() alterne activation et arrêt', async () => {
  const m = montage();
  assert.equal(await m.c.basculer(), true);
  assert.equal(await m.c.basculer(), false);
  assert.equal(m.c.actif, false);
});

test('contrôleur : le cran choisi est relu et borne la commande', async () => {
  const m = montage({ cran: 0.15 });
  await m.c.activer();
  m.detecteur.surDetections({ detections: [personne(100, 50, 60, 180)], largeur: 320, hauteur: 240, t: 200 });
  assert.equal(m.c.suivi.vCran, 0.15);
  for (const k of ['x', 'y', 'w']) assert.ok(Math.abs(m.derniere()[k]) <= 1);
});

// ---------- Pilote : la source « suivi » ----------

test('pilote : la source suivi s\'ajoute aux autres ; toutArreter la remet à zéro et prévient le suivi', () => {
  let arrets = 0;
  const p = new Pilote(() => true, { minuterie: false, horloge: () => 0 });
  p.arretSuivi = () => { arrets++; };
  p.maj('suivi', { x: 0, y: 0.5, w: -0.25 });
  assert.deepEqual(p.calculer(), { vx: 0, vy: 50, w: -25 });
  p.toutArreter();
  assert.deepEqual(p.calculer(), { vx: 0, vy: 0, w: 0 });
  assert.equal(arrets, 1);
  p.arreter();
});

// ---------- détecteur simulé ----------

test('détecteur : analyse une image, saute une vidéo figée et les analyses concurrentes', async () => {
  const video = { readyState: 4, currentTime: 1.0, videoWidth: 640, videoHeight: 480 };
  const libérations = [];
  const modele = {
    detect: () => new Promise((ok) => { libérations.push(() => ok([personne(10, 10, 50, 100)])); }),
  };
  const recus = [];
  const det = new DetecteurPersonne({ chargerModele: async () => modele, obtenirVideo: () => video, obtenirImage: () => ({ width: 320, height: 240 }), horloge: () => 7 });
  det.surDetections = (e) => recus.push(e);
  det.modele = modele; // le chargement, lui, est testé à part (demarrer)
  const premiere = det.analyser();
  assert.equal(await det.analyser(), false, 'une analyse est déjà en cours : la suivante est sautée');
  libérations[0]();
  assert.equal(await premiere, true);
  assert.equal(recus.length, 1);
  assert.equal(recus[0].largeur, 320);
  assert.equal(recus[0].t, 7);
  assert.equal(await det.analyser(), false, 'vidéo figée (même instant) : pas de nouvelle analyse');
  video.currentTime = 1.2;
  const seconde = det.analyser();
  libérations[1]();
  assert.equal(await seconde, true);
  assert.equal(libérations.length, 2, 'deux analyses seulement');
});

test('détecteur : vidéo pas prête -> aucune analyse', async () => {
  const det = new DetecteurPersonne({ chargerModele: async () => ({ detect: async () => [] }), obtenirVideo: () => ({ readyState: 1, currentTime: 0 }) });
  det.modele = { detect: async () => [] };
  assert.equal(await det.analyser(), false);
});

test('détecteur : échec du chargement -> l\'erreur remonte avec un message clair', async () => {
  const det = new DetecteurPersonne({ chargerModele: async () => { throw new Error('Chargement du suivi impossible'); } });
  await assert.rejects(det.demarrer(), /impossible/);
});

// ---------- trame T_SUIVI (poste -> téléphone) ----------

test('trame T_SUIVI : codage de la distance en dm, bornée, et jamais autorisée vers le rover', () => {
  assert.equal(T_SUIVI, 0xf4);
  assert.equal(encoderDistanceSuivi(1), 10);
  assert.equal(encoderDistanceSuivi(0.01), 3);
  assert.equal(encoderDistanceSuivi(99), 50);
  assert.equal(decoderDistanceSuivi(15), 1.5);
  assert.equal(decoderDistanceSuivi(0), 1, 'valeur absurde : 1 m');
  assert.equal(autoriserVersRover(Uint8Array.of(T_SUIVI, SUIVI.ACTIVER)), false);
  assert.equal(autoriserVersRover(Uint8Array.of(T_SUIVI, SUIVI.DISTANCE, 10)), false);
});

test('relais : le PC active le suivi, ne transmet rien au rover, et reprend la main par une manette', () => {
  const sent = [];
  const transport = { connecte: true, envoyer: (t) => { sent.push(t); return true; } };
  const appels = [];
  const suivi = {
    actif: false,
    activer() { appels.push('activer'); this.actif = true; },
    desactiver(r) { appels.push(`desactiver:${r}`); this.actif = false; },
    fixerDistance(m) { appels.push(`distance:${m}`); },
  };
  const r = new Relais(() => transport, { suivi });
  r._depuisPoste(Uint8Array.of(T_SUIVI, SUIVI.ACTIVER));
  r._depuisPoste(Uint8Array.of(T_SUIVI, SUIVI.DISTANCE, 15));
  assert.deepEqual(appels, ['activer', 'distance:1.5']);
  assert.equal(sent.length, 0, 'aucune trame T_SUIVI envoyée au rover');
  r._depuisPoste(Uint8Array.of(T.MANETTE, 10, 0, 0, 0));
  assert.ok(appels.includes('desactiver:commande du PC'), 'une manette du PC coupe le suivi');
  r._depuisPoste(Uint8Array.of(T_SUIVI, SUIVI.ARRETER));
  assert.equal(appels.at(-1), 'desactiver:demandé par le PC');
  r.arreter();
});
