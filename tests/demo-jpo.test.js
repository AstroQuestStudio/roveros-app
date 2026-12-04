// Démo JPO : séquenceur à horloge simulée (enchaînement, pause, passer, arrêts, liaison, tension, condition).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DemoJpo, ETAPES_DEFAUT, RAISONS, PAUSE_ARRET_MS, commandeConnue } from '../js/demo-jpo.js';

/** Horloge, rover simulé et journal des commandes envoyées (avec l'instant d'envoi). */
function banc({ modes = ['explorer', 'base', 'chien', 'arret'], tension = 7.2, connecte = true, envoiOk = () => true } = {}) {
  const b = { t: 0, connecte, tension, modes, log: [], fins: [], etapes: [] };
  b.demo = new DemoJpo({
    horloge: () => b.t,
    lire: () => ({ connecte: b.connecte, tension: b.tension, modes: b.modes }),
    envoyer: (texte) => {
      const ok = envoiOk(texte, b.t);
      b.log.push([b.t, texte]);
      return b.connecte && ok;
    },
    surEtape: (e, i) => b.etapes.push([b.t, i, e.titre]),
    surFin: (raison) => b.fins.push([b.t, raison]),
  });
  return b;
}

/** Fait passer le temps par pas de 250 ms, en appelant tic() à chaque pas. */
function avancer(b, ms) {
  for (let k = 0; k < ms / 250; k += 1) { b.t += 250; b.demo.tic(); }
}

test('étapes par défaut : durées positives, commandes connues, texte présent, arrêt à la fin', () => {
  assert.ok(ETAPES_DEFAUT.length >= 4);
  for (const e of ETAPES_DEFAUT) {
    assert.ok(Number.isFinite(e.duree) && e.duree > 0, `durée de « ${e.titre} »`);
    assert.ok(e.titre && e.annonce, 'titre et annonce');
    for (const c of e.commandes) assert.ok(commandeConnue(c), `commande connue : ${c}`);
  }
  assert.deepEqual(ETAPES_DEFAUT.at(-1).commandes, ['mode arret']);
});

test('commandeConnue : seuls infos et les modes de MODES_FR (durée facultative)', () => {
  assert.equal(commandeConnue('infos'), true);
  assert.equal(commandeConnue('mode explorer 90'), true);
  assert.equal(commandeConnue('mode base'), true);
  assert.equal(commandeConnue('mode inventé'), false);
  assert.equal(commandeConnue('mode'), false);
  assert.equal(commandeConnue('param v_max 0.4'), false);
});

test('déroulé heureux : ordre exact des commandes, « mode arret » entre chaque étape, fin propre', () => {
  const b = banc();
  assert.equal(b.demo.demarrer().ok, true);
  avancer(b, 230000 + 1500 + 250);
  assert.deepEqual(b.log, [
    [0, 'infos'],
    [6000, 'mode arret'],
    [7500, 'mode explorer 90'],
    [97500, 'mode arret'],
    [99000, 'mode base'],
    [129000, 'mode arret'],
    [130500, 'mode chien'],
    [220500, 'mode arret'],
    [222000, 'mode arret'],
    [230000, 'mode arret'],
  ]);
  assert.deepEqual(b.fins, [[231500, RAISONS.FIN]]);
  assert.equal(b.demo.actif, false);
  assert.deepEqual(b.etapes.map((x) => x[1]), [0, 1, 2, 3, 4]);
});

test('un tic ne fait qu\'une transition, même après un long trou (réveil du téléphone)', () => {
  const b = banc();
  b.demo.demarrer();
  b.t += 60000; // téléphone endormi une minute
  b.demo.tic();
  assert.equal(b.demo.vue().index, 0, 'toujours la première étape');
  assert.equal(b.demo.vue().progressionEtape < 0.5, true, 'un tic ne compte qu\'au plus 1 s');
});

test('pause : le rover s\'arrête, le temps se fige, la reprise renvoie les commandes et continue le reste', () => {
  const b = banc();
  b.demo.demarrer();
  avancer(b, 3000);
  b.demo.pauser();
  assert.deepEqual(b.log.at(-1), [3000, 'mode arret']);
  avancer(b, 10000);
  assert.equal(b.demo.vue().index, 0, 'rien ne change pendant la pause');
  assert.equal(b.demo.vue().enPause, true);
  b.demo.reprendre();
  assert.deepEqual(b.log.at(-1), [13000, 'infos'], 'commandes renvoyées à la reprise');
  avancer(b, 3000);
  assert.deepEqual(b.log.at(-1), [16000, 'mode arret'], 'fin de l\'étape après 6 s de jeu seulement');
  assert.equal(b.demo.vue().index, 0);
});

test('passer : arrêt propre puis étape suivante ; passer pendant la pause d\'arrêt enchaîne tout de suite', () => {
  const b = banc();
  b.demo.demarrer();
  avancer(b, 1000);
  b.demo.passer();
  assert.deepEqual(b.log.at(-1), [1000, 'mode arret']);
  b.demo.passer(); // pendant la pause de 1,5 s
  assert.deepEqual(b.log.at(-1), [1000, 'mode explorer 90']);
  assert.equal(b.demo.vue().index, 1);
  assert.equal(PAUSE_ARRET_MS, 1500);
});

test('arrêt d\'urgence : arrêt immédiat, « mode arret » envoyé, plus rien ensuite', () => {
  const b = banc();
  b.demo.demarrer();
  avancer(b, 8000); // dans l'étape « explorer »
  b.demo.urgence();
  assert.deepEqual(b.log.at(-1), [8000, 'mode arret']);
  assert.deepEqual(b.fins, [[8000, RAISONS.URGENCE]]);
  avancer(b, 200000);
  assert.equal(b.log.length, 4, 'aucune commande après l\'urgence');
});

test('arrêt demandé par le présentateur : « mode arret » et raison « arret »', () => {
  const b = banc();
  b.demo.demarrer();
  b.demo.arreter();
  assert.deepEqual(b.fins, [[0, RAISONS.ARRET]]);
  assert.deepEqual(b.log.at(-1), [0, 'mode arret']);
});

test('liaison perdue : la démo s\'arrête à la prochaine occasion', () => {
  const b = banc();
  b.demo.demarrer();
  avancer(b, 2000);
  b.connecte = false;
  avancer(b, 250);
  assert.deepEqual(b.fins, [[2250, RAISONS.LIAISON]]);
  assert.equal(b.demo.actif, false);
});

test('tension basse tenue plus de 2 s : arrêt ; une lecture brève ou à 0 V n\'arrête rien', () => {
  const b = banc();
  b.demo.demarrer();
  b.tension = 0; avancer(b, 5000); // capteur absent : ignoré
  b.tension = 5.2; avancer(b, 1500); // creux bref
  b.tension = 7.0; avancer(b, 1000); // le rail remonte : le compteur repart de zéro
  assert.deepEqual(b.fins, []);
  b.tension = 5.2; avancer(b, 2500);
  assert.deepEqual(b.fins.map((f) => f[1]), [RAISONS.TENSION]);
});

test('démarrage refusé sans liaison, sans modes annoncés, ou sous 5,6 V', () => {
  assert.equal(banc({ connecte: false }).demo.demarrer().raison, 'liaison');
  assert.equal(banc({ modes: [] }).demo.demarrer().raison, 'modes');
  assert.equal(banc({ tension: 5.4 }).demo.demarrer().raison, 'tension');
  assert.equal(banc({ tension: undefined }).demo.demarrer().ok, true, 'pas de tension lue : on démarre');
});

test('condition fausse : l\'étape est sautée sans « mode arret » ni pause supplémentaire', () => {
  const b = banc({ modes: ['base', 'chien', 'arret'] }); // pas d'explorer
  b.demo.demarrer();
  avancer(b, 7500);
  assert.deepEqual(b.log, [[0, 'infos'], [6000, 'mode arret'], [7500, 'mode base']]);
  assert.equal(b.etapes[1][2], 'Je reviens à ma base');
});

test('commande refusée par le rover : la démo s\'arrête (raison « envoi »)', () => {
  const b = banc({ envoiOk: (texte) => texte !== 'mode explorer 90' });
  b.demo.demarrer();
  avancer(b, 7500);
  assert.deepEqual(b.fins, [[7500, RAISONS.ENVOI]]);
  assert.equal(b.demo.actif, false);
});

test('vue : progression globale et temps restant', () => {
  const b = banc();
  assert.equal(b.demo.vue().actif, false);
  b.demo.demarrer();
  avancer(b, 3000);
  const v = b.demo.vue();
  assert.equal(v.titre, 'Bonjour !');
  assert.equal(v.tempsRestantEtape, 3);
  assert.ok(Math.abs(v.progressionEtape - 0.5) < 1e-9);
  assert.ok(v.progression > 0 && v.progression < 1);
  assert.ok(v.tempsRestant > 0);
});

test('un seul appel de démarrage à la fois', () => {
  const b = banc();
  assert.equal(b.demo.demarrer().ok, true);
  assert.equal(b.demo.demarrer().raison, 'deja');
});
