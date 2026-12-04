// Qualité vidéo automatique : échelle de niveaux, descente quand la liaison sature, remontée prudente, taille codée.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ECHELLE, niveauPour, decisionNiveau, debitDepart, debitMax, adapterDebit, hauteurPermise, fpsPermis } from '../js/relais-video.js';
import { encoderTaille, decoderTaille } from '../js/relais-regles.js';

test('échelle : du plus riche au plus léger, débits cohérents', () => {
  for (let i = 1; i < ECHELLE.length; i++) {
    assert.ok(ECHELLE[i].depart <= ECHELLE[i - 1].depart, `le débit de départ ne monte pas au niveau ${i}`);
    assert.ok(ECHELLE[i].hauteur <= ECHELLE[i - 1].hauteur);
  }
  for (const l of ECHELLE) assert.ok(l.min < l.depart && l.depart <= l.max, `${l.hauteur}p${l.fps} : min < départ <= max`);
});

test('débits de départ : valeurs d\'avant conservées pour 720 / 1080', () => {
  assert.equal(debitDepart(720, 60), 3_500_000);
  assert.equal(debitDepart(720, 30), 3_000_000);
  assert.equal(debitDepart(1080, 60), 7_000_000);
  assert.equal(debitDepart(1080, 30), 6_000_000);
  assert.equal(debitMax(720), 5_000_000);
  assert.equal(debitMax(1080), 10_000_000);
  assert.equal(debitMax(360), 1_500_000);
});

test('niveauPour : combinaison exacte, sinon le plus proche en dessous', () => {
  assert.equal(ECHELLE[niveauPour(720, 60)].hauteur, 720);
  assert.equal(ECHELLE[niveauPour(360, 24)].fps, 24);
  assert.equal(ECHELLE[niveauPour(540, 60)].hauteur, 540); // 540p60 n'existe pas : 540p30
  assert.equal(niveauPour(100, 10), ECHELLE.length - 1);
});

test('décision : descend après 3 s de saturation au débit le plus bas, jamais plus bas que le dernier niveau', () => {
  assert.equal(decisionNiveau({ niveau: 2, plafond: 2, saturesS: 2, bonnesS: 0 }), 0);
  assert.equal(decisionNiveau({ niveau: 2, plafond: 2, saturesS: 3, bonnesS: 0 }), 1);
  assert.equal(decisionNiveau({ niveau: ECHELLE.length - 1, plafond: 2, saturesS: 9, bonnesS: 0 }), 0);
});

test('décision : remonte après 20 s de bonne liaison, jamais au-dessus du profil choisi, pas juste après une descente', () => {
  assert.equal(decisionNiveau({ niveau: 4, plafond: 2, saturesS: 0, bonnesS: 19 }), 0);
  assert.equal(decisionNiveau({ niveau: 4, plafond: 2, saturesS: 0, bonnesS: 20 }), -1);
  assert.equal(decisionNiveau({ niveau: 2, plafond: 2, saturesS: 0, bonnesS: 60 }), 0, 'déjà au plafond du profil');
  assert.equal(decisionNiveau({ niveau: 4, plafond: 2, saturesS: 0, bonnesS: 20, montePermis: false }), 0);
});

test('adapterDebit : le plancher dépend du niveau (une 4G faible descend sous 1,5 Mbit/s)', () => {
  const r = adapterDebit(300_000, 200 * 1024, 0, 700_000, 120_000);
  assert.equal(r.debit, 210_000);
  assert.equal(adapterDebit(130_000, 200 * 1024, 0, 700_000, 120_000).debit, 120_000);
  assert.equal(adapterDebit(1_600_000, 200 * 1024, 0).debit, 1_500_000, 'défaut inchangé : plancher 1,5 Mbit/s');
});

test('tailles et cadences permises', () => {
  assert.equal(hauteurPermise(1080), 1080); assert.equal(hauteurPermise(900), 720); assert.equal(hauteurPermise(400), 360); assert.equal(hauteurPermise(10), 240);
  assert.equal(fpsPermis(60), 60); assert.equal(fpsPermis(45), 30); assert.equal(fpsPermis(25), 24); assert.equal(fpsPermis(5), 15);
});

test('octet de taille : 0 = 720 et 1 = 1080 (compatibles), puis 540 / 360 / 240', () => {
  assert.equal(encoderTaille(720), 0); assert.equal(encoderTaille(1080), 1);
  for (const h of [720, 1080, 540, 360, 240]) assert.equal(decoderTaille(encoderTaille(h)), h);
  assert.equal(decoderTaille(99), 720, 'octet inconnu : 720');
});
