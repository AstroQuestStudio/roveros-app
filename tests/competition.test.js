// Tests de la compétition (js/competition.js) et de la mission simulée par le rover de démo (js/faux-rover.js) :
// lecture des lignes « mission … », état de la mission, départ (compte à rebours, une seule commande), vérification,
// STOP (intervention), tracé du sonar, et intégration avec le simulateur. L'horloge et les délais sont injectés.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  lireLigneMission, Mission, Competition, preparerDepart, verifierRover, formaterDuree, tracePolaire, ETAPES,
  DEFAUTS_COMPETITION,
} from '../js/competition.js';
import { FauxRover, planifierMission } from '../js/faux-rover.js';
import { decoder } from '../js/protocole.js';

/** Horloge et délais simulés : planifier(fn, ms) mémorise, avancer(ms) déclenche ce qui est échu. */
function faussesMinuteries() {
  let now = 0;
  const taches = [];
  let id = 0;
  return {
    horloge: () => now,
    planifier: (fn, ms) => { id += 1; taches.push({ id, fn, quand: now + ms }); return id; },
    annulerPlanif: (i) => { const k = taches.findIndex((t) => t.id === i); if (k >= 0) taches.splice(k, 1); },
    avancer(ms) {
      const fin = now + ms;
      for (;;) {
        taches.sort((a, b) => a.quand - b.quand);
        const t = taches[0];
        if (!t || t.quand > fin) break;
        taches.shift();
        now = t.quand;
        t.fn();
      }
      now = fin;
    },
  };
}

test('lireLigneMission : étapes, fin, sonar, mesures ; les autres lignes sont refusées', () => {
  assert.deepEqual(lireLigneMission('mission etape depart t=0.00'), { genre: 'etape', nom: 'depart', t: 0, d: null });
  assert.deepEqual(lireLigneMission('mission etape arret1_ok t=29.40 d=0.31'), { genre: 'etape', nom: 'arret1_ok', t: 29.4, d: 0.31 });
  assert.deepEqual(lireLigneMission('mission fin t=41.20 ok'), { genre: 'fin', t: 41.2, ok: true, motif: '' });
  assert.deepEqual(lireLigneMission('mission fin t=7.10 echec le rover recule : sens des moteurs inversé ?'),
    { genre: 'fin', t: 7.1, ok: false, motif: 'le rover recule : sens des moteurs inversé ?' });
  assert.deepEqual(lireLigneMission('mission sonar a=-60 d=0.00'), { genre: 'sonar', a: -60, d: 0 });
  assert.deepEqual(lireLigneMission('mission mesure ligne d=3.01 lat=0.01 cap=0.40'),
    { genre: 'mesure', type: 'ligne', valeurs: { d: 3.01, lat: 0.01, cap: 0.4 } });
  assert.deepEqual(lireLigneMission('mission mesure immobile duree=10.40 derive=0.02'),
    { genre: 'mesure', type: 'immobile', valeurs: { duree: 10.4, derive: 0.02 } });
  assert.equal(lireLigneMission('mission etape inconnue t=1'), null, 'étape inconnue refusée');
  // Le firmware Rust termine par « mission fin t=… d1=… » sans « ok » : c'est une fin normale.
  assert.deepEqual(lireLigneMission('mission fin t=3.00'), { genre: 'fin', t: 3, ok: true, motif: '' });
  assert.equal(lireLigneMission('mission mesure bizarre d=1'), null);
  assert.equal(lireLigneMission('modes manuel chien'), null, 'une ligne qui n’est pas de mission');
  assert.equal(lireLigneMission(''), null);
});

test('Mission : déroulé complet, frise, durée figée à la fin', () => {
  const m = new Mission();
  assert.equal(m.etat, 'vide');
  assert.equal(m.duree(1000), null);
  m.demarrer(1000);
  assert.equal(m.duree(3500), 2500, 'durée = horloge − départ');
  m.ligne('mission etape depart t=0.00', 1100);
  m.ligne('mission etape ligne_droite t=0.50', 1600);
  const f = m.frise();
  assert.deepEqual(f.map((e) => e.nom), ETAPES, 'une entrée par étape, dans l’ordre');
  assert.equal(f[0].statut, 'fait');
  assert.equal(f[1].statut, 'fait');
  assert.equal(f[2].statut, 'en_cours', 'la première étape non atteinte est en cours');
  assert.equal(f[3].statut, 'avenir');
  m.ligne('mission fin t=41.20 ok', 42000);
  assert.equal(m.etat, 'ok');
  assert.equal(m.duree(99999), 41000, 'la durée reste figée à la fin');
  assert.ok(m.frise().every((e) => e.statut !== 'en_cours'), 'plus rien en cours après la fin');
});

test('Mission : une étape n’est comptée qu’une fois ; un départ redémarre la mission ; le sonar garde le dernier écho', () => {
  const m = new Mission();
  m.demarrer(0);
  assert.equal(m.ligne('mission etape obstacle1 t=25.10 d=0.92', 10), true);
  assert.equal(m.ligne('mission etape obstacle1 t=25.40 d=0.92', 11), false, 'doublon ignoré');
  m.ligne('mission sonar a=-20 d=0.92', 1);
  m.ligne('mission sonar a=-20 d=0.90', 2);
  assert.equal(m.sonar.get(-20), 0.9);
  m.ligne('mission fin t=3.00 echec arrêt demandé', 50);
  assert.equal(m.etat, 'echec');
  m.ligne('mission etape depart t=0.00', 9000);
  assert.equal(m.etat, 'en_cours', 'un nouveau départ repart à zéro');
  assert.equal(m.etapes.size, 1);
  assert.equal(m.sonar.size, 0);
});

test('preparerDepart : défauts du cahier, vitesse facultative, bornes', () => {
  const d = DEFAUTS_COMPETITION;
  const ok = preparerDepart({ d1: '3', attente: '10.4', dist1: '0.3', dist2: '0.1', vitesse: '' });
  assert.equal(ok.ok, true);
  assert.equal(ok.texte, 'mode competition 3.000 10.40 0.30 0.10', 'sans vitesse : le rover garde la sienne');
  assert.equal(ok.params.vitesse, null);
  assert.equal(preparerDepart({ d1: d.d1, attente: d.attente, dist1: d.dist1, dist2: d.dist2, vitesse: '0,35' }).texte,
    'mode competition 2.985 10.25 0.30 0.10 0.35', 'virgule décimale acceptée');
  assert.equal(preparerDepart({ d1: '0', attente: '10', dist1: '0.3', dist2: '0.1' }).ok, false, 'distance nulle refusée');
  assert.equal(preparerDepart({ d1: '3', attente: '', dist1: '0.3', dist2: '0.1' }).ok, false, 'attente vide refusée');
  assert.equal(preparerDepart({ d1: '3', attente: '10', dist1: '0.3', dist2: '0.1', vitesse: '2' }).ok, false, 'vitesse trop haute refusée');
});

test('verifierRover : tout bon, mode absent, erreurs matériel, pas de réponse', () => {
  const bon = verifierRover({ modes: ['manuel', 'competition'], materiel: { err_driver: 0, err_centrale: 0 } });
  assert.equal(bon.ok, true);
  assert.equal(verifierRover({ modes: ['manuel'], materiel: { err_driver: 0, err_centrale: 0 } }).ok, false, 'mode absent');
  const pilote = verifierRover({ modes: ['competition'], materiel: { err_driver: 2, err_centrale: 0 } });
  assert.equal(pilote.ok, false);
  assert.equal(pilote.lignes.find((l) => l.nom === 'Pilote des moteurs').ok, false);
  assert.equal(pilote.lignes.find((l) => l.nom === 'Centrale inertielle').ok, true);
  const muet = verifierRover();
  assert.equal(muet.ok, false);
  assert.ok(muet.lignes.every((l) => !l.ok));
});

test('formaterDuree et tracePolaire', () => {
  assert.equal(formaterDuree(12345), '12,3 s');
  assert.equal(formaterDuree(65200), '1 min 05,2 s');
  assert.equal(formaterDuree(null), '—');
  const pts = tracePolaire(new Map([[0, 2.55], [-60, 0]]));
  assert.deepEqual(pts.map((p) => p.a), [-60, 0], 'triés par angle');
  const devant = pts.find((p) => p.a === 0);
  assert.ok(Math.abs(devant.x) < 1e-9 && Math.abs(devant.y + 100) < 1e-9, 'écho à 2,55 m : tout en haut (0° = devant)');
  const rien = pts.find((p) => p.a === -60);
  assert.equal(rien.echo, false);
  assert.ok(Math.abs(Math.hypot(rien.x, rien.y) - 100) < 1e-9, 'sans écho : tracé au bord');
  assert.ok(tracePolaire(new Map([[30, 1]]))[0].x > 0, 'angles positifs à droite');
});

test('Competition : départ en trois temps (3-2-1) puis UNE commande', () => {
  const t = faussesMinuteries();
  const envois = [];
  const c = new Competition({ ...t, envoyer: (x) => { envois.push(x); return true; } });
  assert.equal(c.depart({ d1: '3', attente: '10.4', dist1: '0.3', dist2: '0.1', vitesse: '' }).ok, true);
  assert.equal(envois.length, 0, 'rien n’est envoyé avant le compte à rebours');
  assert.equal(c.message, 'Départ dans 3…');
  t.avancer(1000); assert.equal(c.message, 'Départ dans 2…');
  t.avancer(1000); assert.equal(c.message, 'Départ dans 1…');
  t.avancer(999); assert.equal(envois.length, 0);
  t.avancer(1); assert.deepEqual(envois, ['mode competition 3.000 10.40 0.30 0.10']);
  assert.equal(c.mission.etat, 'en_cours');
  t.avancer(60000);
  assert.deepEqual(envois, ['mode competition 3.000 10.40 0.30 0.10'], 'jamais de seconde commande');
  assert.equal(c.depart({ d1: '3', attente: '10', dist1: '0.3', dist2: '0.1' }).ok, false, 'pas de second départ pendant la mission');
});

test('Competition : départ annulé pendant le compte à rebours, et envoi refusé', () => {
  const t = faussesMinuteries();
  const envois = [];
  const c = new Competition({ ...t, envoyer: (x) => { envois.push(x); return true; } });
  c.depart({ d1: '3', attente: '10', dist1: '0.3', dist2: '0.1' });
  t.avancer(1500);
  c.stop();
  t.avancer(10000);
  assert.equal(envois.length, 0, 'STOP pendant le compte : aucun départ');
  assert.equal(c.compte, null);
  assert.equal(c.intervention, false, 'pas encore de mission : pas d’intervention');

  const t2 = faussesMinuteries();
  const refus2 = new Competition({ ...t2, envoyer: () => false });
  refus2.depart({ d1: '3', attente: '10', dist1: '0.3', dist2: '0.1' });
  t2.avancer(3000);
  assert.equal(refus2.mission.etat, 'vide', 'envoi refusé : la mission reste vide');
  assert.match(refus2.message, /non envoyé/);
});

test('Competition : STOP pendant la mission compte une intervention ; STOP après la fin non', () => {
  const t = faussesMinuteries();
  let arrets = 0;
  const c = new Competition({ ...t, envoyer: () => true, arreter: () => { arrets += 1; return true; } });
  c.depart({ d1: '3', attente: '10', dist1: '0.3', dist2: '0.1' });
  t.avancer(3000);
  c.recevoirLigne('mission etape depart t=0.00');
  c.stop();
  assert.equal(arrets, 1, 'le STOP part toujours');
  assert.equal(c.intervention, true);
  c.recevoirLigne('mission fin t=4.00 echec arrêt demandé');
  c.stop();
  assert.equal(arrets, 2);
  assert.equal(c.intervention, true, 'l’intervention déjà comptée reste comptée');
});

test('Competition : vérification par les réponses du rover, ou délai sans réponse', () => {
  const t = faussesMinuteries();
  const envoyes = [];
  const c = new Competition({ ...t, envoyer: (x) => { envoyes.push(x); return true; } });
  assert.equal(c.verifier().ok, true);
  assert.deepEqual(envoyes, ['infos', 'materiel'], 'lecture seule');
  c.recevoirLigne('modes manuel chien competition');
  assert.equal(c.resultatVerif, null, 'attend aussi le matériel');
  c.recevoirLigne('materiel cycles=1200 err_driver=0 err_centrale=0 mem=7000');
  assert.equal(c.resultatVerif.ok, true);
  assert.equal(c.verif, null);

  const muet = faussesMinuteries();
  const c2 = new Competition({ ...muet, envoyer: () => true });
  c2.verifier();
  muet.avancer(3000);
  assert.equal(c2.resultatVerif.ok, false);
  assert.match(c2.resultatVerif.lignes[0].detail, /pas de réponse/);
});

test('Competition : pas de vérification pendant une mission', () => {
  const t = faussesMinuteries();
  const c = new Competition({ ...t, envoyer: () => true });
  c.recevoirLigne('mission etape depart t=0.00');
  assert.equal(c.verifier().ok, false);
});

test('planifierMission : déroulé de 40 à 45 s, lignes lisibles, obstacles et balayages présents', () => {
  const { ev, duree } = planifierMission();
  assert.ok(duree > 40 && duree < 45, `durée ${duree.toFixed(1)} s`);
  for (const e of ev) assert.notEqual(lireLigneMission(e.texte), null, `ligne non lue : ${e.texte}`);
  const ordre = ev.filter((e) => e.texte.includes('mission etape')).map((e) => e.texte.split(' ')[2]);
  assert.deepEqual(ordre, ETAPES, 'toutes les étapes, dans l’ordre');
  assert.equal(ev.filter((e) => e.texte.startsWith('mission sonar')).length, 26, 'deux balayages de 13 secteurs');
  assert.ok(ev.some((e) => e.texte.startsWith('mission etape obstacle1')));
  assert.ok(ev.some((e) => e.texte.startsWith('mission etape obstacle2')));
  assert.equal(ev.at(-1).texte, `mission fin t=${duree.toFixed(2)} ok`);
  const immobile = ev.find((e) => e.texte.startsWith('mission mesure immobile'));
  assert.ok(lireLigneMission(immobile.texte).valeurs.duree === 10.4, 'attente du cahier par défaut');
});

test('FauxRover en démo : « mode competition » déroule la mission jusqu’à « ok »', () => {
  const trames = [];
  const rover = new FauxRover({ sortie: (t) => trames.push(decoder(t)), planifier: (fn) => fn(), alea: () => 0.5 });
  rover.commande('mode competition');
  const lignes = () => trames.filter((x) => x.type === 'texte').map((x) => x.texte);
  assert.ok(lignes().some((l) => l === 'mission etape depart t=0.00'), 'départ émis tout de suite');
  rover.commande('mode competition');
  assert.ok(lignes().includes('err mission déjà en cours'), 'pas deux missions à la fois');
  for (let i = 0; i < 1000 && !lignes().some((l) => l.startsWith('mission fin')); i++) rover.pas(0.05);
  const fin = lignes().find((l) => l.startsWith('mission fin'));
  assert.equal(fin, `mission fin t=${planifierMission().duree.toFixed(2)} ok`);
  const m = new Mission();
  m.demarrer(0);
  for (const l of lignes()) m.ligne(l, 0);
  assert.equal(m.etat, 'ok');
  assert.equal(m.frise().every((e) => e.statut === 'fait'), true, 'toutes les étapes ont été vues');
});

test('FauxRover : « mode arret » pendant la mission la termine en échec', () => {
  const trames = [];
  const rover = new FauxRover({ sortie: (t) => trames.push(decoder(t)), planifier: (fn) => fn(), alea: () => 0.5 });
  rover.commande('mode competition 3 10.4 0.3 0.1');
  for (let i = 0; i < 40; i++) rover.pas(0.05);
  rover.commande('mode arret');
  const fin = trames.filter((x) => x.type === 'texte').map((x) => x.texte).find((l) => l.startsWith('mission fin'));
  assert.match(fin, /^mission fin t=2\.\d+ echec arrêt demandé$/);
  assert.equal(rover.mission, null);
  assert.equal(rover.mode, 'manuel');
});

test('FauxRover : firmware sans compétition (ancien) : la mission est refusée', () => {
  const trames = [];
  const rover = new FauxRover({ sortie: (t) => trames.push(decoder(t)), planifier: (fn) => fn(), alea: () => 0.5, firmware: 'rust-ancien' });
  rover.commande('mode competition');
  const textes = trames.filter((x) => x.type === 'texte').map((x) => x.texte);
  assert.ok(textes.some((l) => /mode indisponible/.test(l)), 'firmware ancien : pas de mission');
});

// ---------------------------------------------------------------------------------------------------------------
// Feuille de score (js/competition-score.js) : barème ligne par ligne, bornes, pénalités, historique tolérant, exports.
// ---------------------------------------------------------------------------------------------------------------
import { calculerScore, CRITERES, lireHistorique, ecrireHistorique, ajouterEssai, meilleureDesTrois, exporterCsv, exporterJson } from '../js/competition-score.js';

/** Une run parfaite : tous les critères tenus, mission en 55 s. */
const PARFAITE = {
  depart: true, d: 3.0, lat: 1.5, arret: 10.4, rotation: 90, dist1: 30, dist1min: 28, demiTour: 180,
  obstacle1: true, obstacle2: true, dist2: 10, duree: 55,
};

test('barème : tous les critères, bornes incluses, points par critère', () => {
  assert.equal(CRITERES.reduce((s, c) => s + c.points, 0), 100, 'les critères valent 100 points au total');
  const ok = (id, s) => CRITERES.find((c) => c.id === id).ok(s);
  assert.equal(ok('parcours', { d: 3.05 }), true);
  assert.equal(ok('parcours', { d: 3.06 }), false);
  assert.equal(ok('deviation', { lat: -3 }), true);
  assert.equal(ok('deviation', { lat: 3.1 }), false);
  assert.equal(ok('depassement', { d: 3.02 }), true);
  assert.equal(ok('depassement', { d: 3.03 }), false);
  assert.equal(ok('arret10', { arret: 10 }), true);
  assert.equal(ok('arret10', { arret: 11 }), true);
  assert.equal(ok('arret10', { arret: 11.1 }), false);
  assert.equal(ok('rotation', { rotation: -85 }), true, 'la rotation est comptée en valeur absolue');
  assert.equal(ok('rotation', { rotation: 84 }), false);
  assert.equal(ok('arret30', { dist1: 27, dist1min: 25 }), true);
  assert.equal(ok('arret30', { dist1: 33, dist1min: 30 }), true);
  assert.equal(ok('arret30', { dist1: 34, dist1min: 30 }), false);
  assert.equal(ok('arret30', { dist1: 30, dist1min: 24.9 }), false, 'jamais sous 25 cm');
  assert.equal(ok('arret30', { dist1: 30 }), false, 'sans la distance minimale : pas de point');
  assert.equal(ok('demi_tour', { demiTour: 175 }), true);
  assert.equal(ok('demi_tour', { demiTour: 186 }), false);
  assert.equal(ok('arret_final', { dist2: 8 }), true);
  assert.equal(ok('arret_final', { dist2: 12.1 }), false);
  assert.equal(ok('arret_final', {}), false, 'mesure absente : jamais dans la tolérance');
});

test('calcul : run parfaite = 100 + bonus durée 30 ; bonus design à part ; mesures absentes = 0 point', () => {
  const r = calculerScore(PARFAITE);
  assert.equal(r.criteres, 100);
  assert.equal(r.brut, 130);
  assert.equal(r.total, 130);
  assert.equal(calculerScore({ ...PARFAITE, design: true }).total, 150);
  const vide = calculerScore({});
  assert.equal(vide.criteres, 0);
  assert.equal(vide.total, 0);
  assert.equal(vide.lignes.filter((l) => l.categorie === 'critere').length, 11);
  assert.ok(vide.lignes.filter((l) => l.categorie === 'critere').every((l) => l.points === 0));
});

test('bonus : pas de bonus de durée si un critère manque ; durée > 60 s : pas de bonus', () => {
  assert.equal(calculerScore({ ...PARFAITE, duree: 60 }).lignes.find((l) => l.id === 'bonus_duree').points, 30, 'exactement 60 s compte');
  assert.equal(calculerScore({ ...PARFAITE, duree: 60.1 }).lignes.find((l) => l.id === 'bonus_duree').points, 0);
  assert.equal(calculerScore({ ...PARFAITE, lat: 5 }).lignes.find((l) => l.id === 'bonus_duree').points, 0, 'un critère manque');
});

test('pénalités : intervention −20, contact −15, dépassement −10 (d > 3,02), arrêt < 10 s −10, durée > 75 s −50', () => {
  const pen = (s, id) => calculerScore(s).lignes.find((l) => l.id === id);
  assert.equal(pen({ ...PARFAITE, intervention: true }, 'intervention').points, -20);
  assert.equal(pen({ ...PARFAITE, contact: true }, 'contact').points, -15);
  assert.equal(pen({ ...PARFAITE, d: 3.1 }, 'depassement_point').points, -10);
  assert.equal(pen({ ...PARFAITE, arret: 9.9 }, 'arret_court').points, -10);
  assert.equal(pen({ ...PARFAITE, duree: 75.5 }, 'duree_longue').points, -50);
  assert.equal(pen(PARFAITE, 'intervention').points, 0, 'sans intervention : ligne à zéro');
  assert.equal(calculerScore({ ...PARFAITE, intervention: true, contact: true }).total, 130 - 35);
});

test('échec (sortie de piste) : total 0 quel que soit le reste ; le total ne descend jamais sous 0', () => {
  const echec = calculerScore({ ...PARFAITE, echec: true });
  assert.equal(echec.echec, true);
  assert.equal(echec.total, 0);
  assert.equal(echec.brut, 130, 'le brut reste affiché');
  const catastrophe = calculerScore({ duree: 90, intervention: true, contact: true, d: 4 });
  assert.equal(catastrophe.brut < 0, true);
  assert.equal(catastrophe.total, 0, 'plancher à 0');
});

test('historique : aller-retour, meilleure des 3 dernières, stockage absent ou en panne', () => {
  const memoire = new Map();
  const stock = { getItem: (k) => (memoire.has(k) ? memoire.get(k) : null), setItem: (k, v) => memoire.set(k, String(v)) };
  let liste = [];
  for (const total of [40, 90, 70, 60]) {
    liste = ajouterEssai(liste, { d: 3 }, { total, brut: total, echec: false, criteres: 0, lignes: [] }, new Date(2026, 11, 17));
  }
  assert.deepEqual(liste.map((e) => e.id), [1, 2, 3, 4]);
  assert.equal(meilleureDesTrois(liste), 90, 'parmi les 3 dernières : 90, 70, 60 -> 90');
  assert.equal(meilleureDesTrois([]), null);
  assert.equal(ecrireHistorique(liste, stock), true);
  assert.equal(lireHistorique(stock).length, 4);
  const panne = { getItem() { throw new Error('bloqué'); }, setItem() { throw new Error('plein'); } };
  assert.deepEqual(lireHistorique(panne), [], 'lecture impossible : liste vide, sans erreur');
  assert.equal(ecrireHistorique(liste, panne), false, 'écriture impossible : signalée, sans erreur');
  memoire.set('roveros.competition.essais', '{pas du json');
  assert.deepEqual(lireHistorique(stock), [], 'donnée corrompue : liste vide');
  assert.deepEqual(lireHistorique(null), [], 'pas de stockage du tout');
});

test('exports : CSV à séparateur « ; » avec une tentative par ligne ; JSON relisible', () => {
  const r = calculerScore({ ...PARFAITE, design: true });
  const liste = ajouterEssai([], PARFAITE, r, new Date('2026-12-17T10:00:00Z'));
  const csv = exporterCsv(liste).split('\n');
  assert.equal(csv.length, 2, 'un en-tête et une tentative');
  assert.equal(csv[0].split(';')[0], 'n');
  assert.equal(csv[0].split(';').length, csv[1].split(';').length, 'même nombre de colonnes');
  assert.equal(csv[1].split(';')[2], '150', 'total avec bonus design (+20)');
  assert.equal(exporterCsv([]).split('\n').length, 1);
  const json = JSON.parse(exporterJson(liste));
  assert.equal(json.essais.length, 1);
  assert.equal(json.essais[0].resultat.total, 150);
});

// ---------------------------------------------------------------------------------------------------------------
// Atelier de préparation (js/competition-prep.js) : correction du tpm, sonar, réglages, fiche, stockage en panne.
// ---------------------------------------------------------------------------------------------------------------
import { corrigerTpm, medianeRecente, comparerSonar, lireReglages, ficheValidation, lirePreparation, ecrirePreparation, ETAPES_PREP } from '../js/competition-prep.js';

test('correction du tpm : tpm × d_rover / d_ruban, alerte au-delà de 20 %, entrées invalides refusées', () => {
  const r = corrigerTpm({ tpmActuel: 14000, dRover: 2.9, dRuban: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.valeur, Math.round((14000 * 2.9) / 3));
  assert.equal(r.alerte, '', 'écart de 3 % : pas d’alerte');
  assert.match(corrigerTpm({ tpmActuel: 14000, dRover: 2, dRuban: 3 }).alerte, /20 %/);
  assert.equal(corrigerTpm({ tpmActuel: undefined, dRover: 3, dRuban: 3 }).ok, false);
  assert.equal(corrigerTpm({ tpmActuel: 14000, dRover: 3, dRuban: 0 }).ok, false, 'division par zéro refusée');
  // Vérification de la formule : si le rover a estimé 2,9 m pour 3,0 m réels, le nouveau tpm donne bien 3,0 m
  const nouveau = corrigerTpm({ tpmActuel: 14000, dRover: 2.9, dRuban: 3 }).valeur;
  assert.ok(Math.abs(14000 * 2.9 / 3 - nouveau) < 1, 'tpm corrigé = tpm × d_rover / d_ruban');
});

test('sonar : médiane des dernières mesures utiles, comparaison au ruban', () => {
  assert.equal(medianeRecente([0, 0, 10, 20, 30]), 20, 'les 0 (rien vu) sont ignorés');
  assert.equal(medianeRecente([10, 20]), 15);
  assert.equal(medianeRecente([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3), 9, 'seulement les 3 dernières');
  assert.equal(medianeRecente([0, 0]), null);
  assert.deepEqual(comparerSonar(30, 31), { ok: true, ecart: 1 });
  assert.equal(comparerSonar(30, 36).ok, false);
  assert.equal(comparerSonar(null, 30).ok, null, 'sans ruban : pas de verdict');
});

test('réglages : lecture de « reglage NOM=valeur … », confirmation « enregistre », autres lignes refusées', () => {
  assert.deepEqual(lireReglages('reglage tpm=14000 vitesse=0.5'), [{ nom: 'tpm', valeur: 14000 }, { nom: 'vitesse', valeur: 0.5 }]);
  assert.deepEqual(lireReglages('reglage tpm=13533 enregistre'), [{ nom: 'tpm', valeur: 13533 }]);
  assert.deepEqual(lireReglages('reglage'), []);
  assert.equal(lireReglages('modes manuel'), null);
});

test('fiche de validation : une section par étape (7), mesures et calibration reçues', () => {
  assert.equal(ETAPES_PREP.length, 7);
  assert.deepEqual(ETAPES_PREP.map((s) => s.id), ['1', '2', '3', '4', '5', '6', '7']);
  const fiche = ficheValidation({
    etapes: { 3: { fait: true, note: 'bon' } },
    tpm: { avant: 14000, dRover: 2.9, dRuban: 3, nouveau: 13533, envoye: true },
    cap: { lateral: 0.012, cap: -0.8 },
    sonar: { ruban: 10, mediane: 11, ecart: 1 },
    urgenceDelai: '0.4',
    calib: ['calib tpm=14120 (avant 14000)'],
  }, new Date(2026, 11, 17));
  assert.match(fiche, /^# Fiche de validation/);
  for (const s of ETAPES_PREP) assert.ok(fiche.includes(`## ${s.id}. ${s.titre}`), `section ${s.id}`);
  assert.match(fiche, /tpm corrigé : 13533/);
  assert.match(fiche, /Envoyé au rover : oui/);
  assert.match(fiche, /Déviation latérale : 1,2 cm/);
  assert.match(fiche, /Délai d’arrêt observé : 0.4 s/);
  assert.match(fiche, /calib tpm=14120/);
  assert.match(fiche, /## 3\. Précision[\s\S]*État : fait/);
});

test('stockage de la préparation : tolérant aux pannes', () => {
  const memoire = new Map();
  const stock = { getItem: (k) => (memoire.has(k) ? memoire.get(k) : null), setItem: (k, v) => memoire.set(k, String(v)) };
  assert.equal(ecrirePreparation({ etapes: { 1: { fait: true } } }, stock), true);
  assert.equal(lirePreparation(stock).etapes['1'].fait, true);
  const panne = { getItem() { throw new Error('bloqué'); }, setItem() { throw new Error('plein'); } };
  assert.deepEqual(lirePreparation(panne), { etapes: {} });
  assert.equal(ecrirePreparation({}, panne), false);
  assert.deepEqual(lirePreparation(null), { etapes: {} });
});

test('FauxRover : « reglage » liste les réglages ; « reglage NOM valeur » enregistre dans les bornes', () => {
  const trames = [];
  const rover = new FauxRover({ sortie: (t) => trames.push(decoder(t)), planifier: (fn) => fn(), alea: () => 0.5 });
  rover.commande('reglage');
  rover.commande('reglage tpm 15000');
  rover.commande('reglage tpm 999999');
  const textes = trames.filter((x) => x.type === 'texte').map((x) => x.texte);
  assert.ok(textes.some((l) => /^reglage .*tpm=14000/.test(l)), 'liste avec tpm');
  assert.ok(textes.includes('reglage tpm=15000 enregistre'));
  assert.ok(textes.includes('reglage tpm=30000 enregistre'), 'borné au maximum du rover');
  rover.commande('reglage inconnu 3');
  assert.ok(trames.filter((x) => x.type === 'texte').some((x) => /^err reglage/.test(x.texte)));
});

test('lignes du firmware Rust : préfixe evt, noms d\'étapes, fin sans « ok », échec', () => {
  assert.deepEqual(lireLigneMission('evt mission etape ligne t=0.85'),
    { genre: 'etape', nom: 'ligne_droite', t: 0.85, d: null });
  assert.equal(lireLigneMission('evt mission etape stabilise t=30.20').nom, 'arret1_ok');
  assert.equal(lireLigneMission('evt mission etape approche2 t=38.00').nom, 'arret2');
  const fin = lireLigneMission('evt mission fin t=49.10 d1=2.999 dev=0.1 cap=0.0 derive=0.0 rot=89.6 obs1=0.300 obs2=0.101');
  assert.equal(fin.genre, 'fin');
  assert.equal(fin.ok, true);
  assert.equal(fin.t, 49.1);
  const echec = lireLigneMission('evt mission echec cible_perdue t=37.40');
  assert.deepEqual(echec, { genre: 'fin', t: 37.4, ok: false, motif: 'cible_perdue' });
  assert.equal(lireLigneMission('evt mission sonar a=-15 d=0.92').genre, 'sonar');
  assert.equal(lireLigneMission('evt mission mesure arret2 d=0.121 avant=0.101').type, 'arret2');
  assert.equal(lireLigneMission('evt mission etape inconnue t=1'), null);
});
