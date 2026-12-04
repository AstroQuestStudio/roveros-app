// Tests du recul du tir (js/recul-tir.js) avec une horloge injectée : durées, plafonds de vitesse, cadence, annulation,
// garde pendant l'impulsion, refus selon les informations du rover, et intégration au pilote (source « sons »).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RECUL, fractionRecul, raisonRefusRecul, Recul, lireReculPref, ecrireReculPref } from '../js/recul-tir.js';
import { Pilote } from '../js/manettes.js';

/** Enregistre les consignes envoyées et une horloge qu'on avance à la main. */
function banc({ garde = () => null } = {}) {
  let t = 0;
  const valeurs = [];
  const fins = [];
  const recul = new Recul({
    horloge: () => t,
    appliquer: (y) => valeurs.push(y),
    garde,
    surFin: (raison) => fins.push(raison),
  });
  return { recul, valeurs, fins, avancer: (ms) => { t = ms; }, get t() { return t; } };
}

const INFO_BONNE = { etat: { flags: {} }, dernierEtatMs: 0, maintenant: 0, sonarCm: 0 };

test('vitesse : le recul reste à 0,25 m/s au plus, quelle que soit la vitesse max choisie', () => {
  for (const vmax of [0.1, 0.15, 0.2, 0.25, 0.5, 1.0, 1.2, 3]) {
    const v = fractionRecul(vmax) * vmax;
    assert.ok(v <= RECUL.PLAFOND + 1e-9, `vmax ${vmax} : ${v} m/s`);
    assert.ok(v <= RECUL.VITESSE + 1e-9, `vmax ${vmax} : ${v} m/s`);
  }
  assert.ok(Math.abs(fractionRecul(1.0) * 1.0 - 0.25) < 1e-9);
  assert.equal(fractionRecul(0.2), 1); // vitesse max plus basse : recul plus lent, jamais plus rapide
});

test('séquence : 200 ms en arrière, 200 ms en avant, puis arrêt ; sans nouvelle consigne entre deux', () => {
  const b = banc();
  assert.equal(b.recul.demarrer(0.5, 0).ok, true);
  assert.deepEqual(b.valeurs, [-0.5]);
  b.recul.tick(100); // toujours en arrière : rien de nouveau
  assert.deepEqual(b.valeurs, [-0.5]);
  b.recul.tick(200); // avant
  b.recul.tick(399);
  assert.deepEqual(b.valeurs, [-0.5, 0.5]);
  b.recul.tick(400); // fin
  assert.deepEqual(b.valeurs, [-0.5, 0.5, 0]);
  assert.equal(b.recul.actif, false);
  assert.deepEqual(b.fins, ['fin de l’impulsion']);
});

test('cadence : pas de deuxième impulsion avant 1,5 s, une fois ce délai passé oui', () => {
  const b = banc();
  b.recul.demarrer(0.25, 0);
  b.recul.tick(400); // fin : le recul est à nouveau libre, mais la cadence ne l'est pas
  assert.equal(b.recul.demarrer(0.25, 1000).ok, false);
  assert.equal(b.recul.demarrer(0.25, 1000).raison, 'un tir toutes les 1,5 s au plus');
  assert.equal(b.recul.demarrer(0.25, RECUL.CADENCE_MS).ok, true);
});

test('impulsion déjà en cours : un second tir ne la relance pas', () => {
  const b = banc();
  b.recul.demarrer(0.25, 0);
  const r = b.recul.demarrer(0.25, 50);
  assert.equal(r.ok, false);
  assert.equal(b.valeurs.length, 1);
});

test('annulation : une commande manuelle remet la consigne à 0 tout de suite et rien ne repart', () => {
  const b = banc();
  b.recul.demarrer(0.25, 0);
  b.recul.annuler('commande du pilote');
  assert.deepEqual(b.valeurs, [-0.25, 0]);
  b.recul.tick(250);
  b.recul.tick(300);
  assert.deepEqual(b.valeurs, [-0.25, 0]);
  assert.deepEqual(b.fins, ['commande du pilote']);
  assert.equal(b.recul.actif, false);
});

test('garde : si les conditions changent pendant l’impulsion (urgence, liaison, obstacle), elle s’arrête au tick suivant', () => {
  let bloque = null;
  const b = banc({ garde: () => bloque });
  b.recul.demarrer(0.25, 0);
  bloque = "arrêt d'urgence";
  b.recul.tick(100);
  assert.deepEqual(b.valeurs, [-0.25, 0]);
  assert.deepEqual(b.fins, ["arrêt d'urgence"]);
});

test('garde : un recul refusé au départ n’envoie rien au pilote', () => {
  const b = banc({ garde: () => 'liaison coupée' });
  const r = b.recul.demarrer(0.25, 0);
  assert.deepEqual(r, { ok: false, raison: 'liaison coupée' });
  assert.deepEqual(b.valeurs, []);
  assert.equal(b.recul.actif, false);
});

test('refus : la matrice des conditions (case, urgence, liaison, information, drapeaux, sonar)', () => {
  const bon = { ...INFO_BONNE, active: true, urgence: false, liaison: true };
  assert.equal(raisonRefusRecul(bon), null);
  assert.match(raisonRefusRecul({ ...bon, active: false }), /désactivé/);
  assert.match(raisonRefusRecul({ ...bon, urgence: true }), /urgence/);
  assert.match(raisonRefusRecul({ ...bon, liaison: false }), /liaison/);
  assert.match(raisonRefusRecul({ ...bon, etat: null }), /information/); // mode léger : refus par prudence
  assert.match(raisonRefusRecul({ ...bon, dernierEtatMs: -5000, maintenant: 0 }), /information/); // trop vieux
  assert.match(raisonRefusRecul({ ...bon, etat: { flags: { obstacle: true } } }), /obstacle/);
  assert.match(raisonRefusRecul({ ...bon, etat: { flags: { choc: true } } }), /choc/);
  assert.match(raisonRefusRecul({ ...bon, sonarCm: NaN }), /absent/); // pas d'information de sonar : refus
  assert.match(raisonRefusRecul({ ...bon, sonarCm: 30 }), /sonar/);
  assert.equal(raisonRefusRecul({ ...bon, sonarCm: 0 }), null); // 0 = rien vu
  assert.equal(raisonRefusRecul({ ...bon, sonarCm: 255 }), null); // au-delà de la portée
  assert.equal(raisonRefusRecul({ ...bon, sonarCm: 120 }), null);
});

test('case « Recul du tir » : décochée par défaut, mémorisée, et tolérante aux stockages en erreur', () => {
  const m = new Map();
  const stock = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
  assert.equal(lireReculPref(stock), false);
  assert.equal(ecrireReculPref(stock, true), true);
  assert.equal(lireReculPref(stock), true);
  const casse = { getItem: () => { throw new Error('privé'); }, setItem: () => { throw new Error('quota'); } };
  assert.equal(lireReculPref(casse), false);
  assert.equal(ecrireReculPref(casse, true), false);
  assert.equal(lireReculPref(null), false);
});

test('pilote : la source « sons » s’ajoute à la commande, et une commande manuelle appelle surManuel', () => {
  let manuel = 0;
  const p = new Pilote(() => true, { minuterie: false, horloge: () => 0 });
  p.surManuel = () => { manuel++; };
  p.maj('sons', { x: 0, y: -0.25, w: 0 });
  assert.equal(p.calculer().vy, -25);
  assert.equal(manuel, 0, 'le recul lui-même n’annule pas le recul');
  p.maj('joystick', { x: 0.5, y: 0, w: 0 });
  assert.equal(manuel, 1, 'le joystick annule le recul');
  p.toutArreter();
  assert.equal(p.calculer().vy, 0, 'l’arrêt remet la source « sons » à zéro');
  assert.equal(manuel, 2);
});
