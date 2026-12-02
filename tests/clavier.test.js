// Clavier : pavé numérique, flèches, relâchement par touche physique.
import test from 'node:test';
import assert from 'node:assert/strict';

// `Clavier` écoute `window` : on en fournit un minimal avant d'importer le module.
const ecouteurs = {};
globalThis.window = { addEventListener: (type, f) => { (ecouteurs[type] ??= []).push(f); } };
const { Clavier, actionTouche, toucheArret } = await import('../js/manettes.js');

const touche = (type, ev) => ecouteurs[type].forEach((f) => f({ ctrlKey: false, metaKey: false, altKey: false, target: null, preventDefault() {}, ...ev }));

test('pavé numérique : 8/2/4/6 se déplacent, 7/9 tournent, avec ou sans verrouillage numérique', () => {
  assert.equal(actionTouche({ key: '8', code: 'Numpad8' }), 'avant');
  assert.equal(actionTouche({ key: 'ArrowUp', code: 'Numpad8' }), 'avant'); // verrouillage numérique coupé
  assert.equal(actionTouche({ key: '2', code: 'Numpad2' }), 'arriere');
  assert.equal(actionTouche({ key: '4', code: 'Numpad4' }), 'gauche');
  assert.equal(actionTouche({ key: '6', code: 'Numpad6' }), 'droite');
  assert.equal(actionTouche({ key: '7', code: 'Numpad7' }), 'tourneG');
  assert.equal(actionTouche({ key: '9', code: 'Numpad9' }), 'tourneD');
  assert.equal(actionTouche({ key: '5', code: 'Numpad5' }), null); // 5 = arrêt, pas un déplacement
  assert.equal(actionTouche({ key: '8', code: 'Digit8' }), null); // la rangée de chiffres ne pilote pas
});

test('arrêt : espace ou 5 du pavé numérique', () => {
  assert.ok(toucheArret({ key: ' ', code: 'Space' }));
  assert.ok(toucheArret({ key: '5', code: 'Numpad5' }));
  assert.ok(!toucheArret({ key: '5', code: 'Digit5' }));
});

test('diagonale : flèche haut + flèche droite, puis relâchement une à une', () => {
  const vus = [];
  new Clavier((x, y, w) => vus.push([x, y, w]));
  touche('keydown', { key: 'ArrowUp', code: 'ArrowUp' });
  touche('keydown', { key: 'ArrowRight', code: 'ArrowRight' });
  assert.deepEqual(vus.at(-1), [1, 1, 0]);
  touche('keyup', { key: 'ArrowUp', code: 'ArrowUp' });
  assert.deepEqual(vus.at(-1), [1, 0, 0]);
  touche('keyup', { key: 'ArrowRight', code: 'ArrowRight' });
  assert.deepEqual(vus.at(-1), [0, 0, 0]);
});

test('le verrouillage numérique change entre appui et relâchement : la touche est quand même lâchée', () => {
  const vus = [];
  new Clavier((x, y, w) => vus.push([x, y, w]));
  touche('keydown', { key: '8', code: 'Numpad8' });
  assert.deepEqual(vus.at(-1), [0, 1, 0]);
  touche('keyup', { key: 'ArrowUp', code: 'Numpad8' }); // le relâchement arrive avec une autre valeur de `key`
  assert.deepEqual(vus.at(-1), [0, 0, 0]);
});

test('flèche haut + 8 : relâcher une des deux ne coupe pas l\'avance', () => {
  const vus = [];
  new Clavier((x, y, w) => vus.push([x, y, w]));
  touche('keydown', { key: 'ArrowUp', code: 'ArrowUp' });
  touche('keydown', { key: '8', code: 'Numpad8' });
  touche('keyup', { key: '8', code: 'Numpad8' });
  assert.deepEqual(vus.at(-1), [0, 1, 0]);
  touche('keyup', { key: 'ArrowUp', code: 'ArrowUp' });
  assert.deepEqual(vus.at(-1), [0, 0, 0]);
});

test('perdre le focus lâche toutes les touches', () => {
  const vus = [];
  new Clavier((x, y, w) => vus.push([x, y, w]));
  touche('keydown', { key: 'ArrowUp', code: 'ArrowUp' });
  touche('keydown', { key: '9', code: 'Numpad9' });
  assert.deepEqual(vus.at(-1), [0, 1, 1]);
  ecouteurs.blur.forEach((f) => f());
  assert.deepEqual(vus.at(-1), [0, 0, 0]);
});
