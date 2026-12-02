// Manette de jeu : zone morte, courbe, superposition des axes, gâchettes, boutons à l'appui.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adoucir, stick, facteurGachettes, commandeDepuis, ManetteJeu } from '../js/manette-jeu.js';

const pad = (axes, boutons = {}) => ({ axes, buttons: Array.from({ length: 16 }, (_, i) => ({ value: boutons[i] ?? 0, pressed: (boutons[i] ?? 0) > 0.5 })) });

test('zone morte : rien sous 12 %, pleine course au bout, courbe douce entre les deux', () => {
  assert.equal(adoucir(0.1), 0);
  assert.equal(adoucir(-0.12), 0);
  assert.equal(adoucir(1), 1);
  assert.equal(adoucir(-1), -1);
  assert.ok(adoucir(0.5) < 0.5 && adoucir(0.5) > 0, 'courbe douce : moins de 50 % à mi-course');
});

test('stick : la zone morte porte sur le module, la diagonale reste une diagonale', () => {
  assert.deepEqual(stick(0.08, 0.08), { x: 0, y: 0 }); // module 0,11 < 0,12
  const d = stick(0.5, 0.5);
  assert.ok(Math.abs(d.x - d.y) < 1e-9 && d.x > 0, 'diagonale à 45°');
  const a = stick(0.15, 0.9); // un axe presque nul : il ne disparaît pas (pas de zone morte par axe)
  assert.ok(a.x > 0);
});

test('gâchettes : repos 70 %, droite jusqu\'à 100 %, gauche = précision', () => {
  assert.ok(Math.abs(facteurGachettes(0, 0) - 0.7) < 1e-9);
  assert.ok(Math.abs(facteurGachettes(0, 1) - 1) < 1e-9);
  assert.ok(facteurGachettes(1, 0) < 0.3);
});

test('commande : avancer en tournant et en glissant en même temps (les trois axes se superposent)', () => {
  const c = commandeDepuis(pad([0.6, -0.8, 0.7], { 7: 1 }));
  assert.ok(c.y > 0.3, 'avant');
  assert.ok(c.x > 0.1, 'côté');
  assert.ok(c.w > 0.1, 'rotation');
});

test('manette : une commande par changement, STOP à l\'appui de A, un seul événement par appui', () => {
  const cmds = []; const btns = [];
  const m = new ManetteJeu((x, y, w, a) => cmds.push([+x.toFixed(2), +y.toFixed(2), +w.toFixed(2), a]), (n) => btns.push(n));
  m.traiter(pad([0, -1, 0]));
  m.traiter(pad([0, -1, 0])); // identique : rien de plus
  assert.equal(cmds.length, 1);
  assert.ok(cmds[0][1] > 0 && cmds[0][3]);
  m.traiter(pad([0, 0, 0])); // lâché : une commande nulle
  assert.deepEqual(cmds.at(-1), [0, 0, 0, false]);
  m.traiter(pad([0, 0, 0], { 0: 1 }));
  m.traiter(pad([0, 0, 0], { 0: 1 })); // bouton tenu : un seul « stop »
  assert.deepEqual(btns, ['stop']);
  m.traiter(pad([0, 0, 0]));
  m.traiter(pad([0, 0, 0], { 5: 1, 3: 1 }));
  assert.deepEqual(btns.slice(1).sort(), ['cran+', 'securites']);
});
