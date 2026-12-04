// Caméra « pro » du téléphone : zoom, torche, mise au point, exposition. Codages, bornage, capacités annoncées, émetteur
// avec une piste factice (aucune caméra réelle).
import test from 'node:test';
import assert from 'node:assert/strict';
import { encoderZoom, decoderZoom, encoderExposition, decoderExposition, borner, capacitesCamera, lireInfoVideo, commandesVideo } from '../js/relais-regles.js';
import { EmetteurVideo } from '../js/relais-video.js';

test('zoom : octet = zoom × 10, borné 1…255 ; aller-retour', () => {
  assert.equal(encoderZoom(2.5), 25);
  assert.equal(encoderZoom(0.5), 5, '0,5× tient dans un octet');
  assert.equal(encoderZoom(0), 10, 'valeur absurde : 1× par défaut');
  assert.equal(encoderZoom(100), 255);
  assert.equal(decoderZoom(encoderZoom(4)), 4);
});

test('exposition : demi-pas, 0 EV = octet 8, ±2 EV = 4…12 ; aller-retour', () => {
  assert.equal(encoderExposition(0), 8);
  assert.equal(encoderExposition(-2), 4);
  assert.equal(encoderExposition(2), 12);
  assert.equal(encoderExposition(0.5), 9);
  assert.equal(decoderExposition(12), 2);
  assert.equal(decoderExposition(encoderExposition(-1.5)), -1.5);
});

test('bornage : clamp puis arrondi au pas, jamais hors des capacités', () => {
  const zoom = { min: 1, max: 4, step: 0.1 };
  assert.equal(borner(0.5, zoom), 1);
  assert.equal(borner(9, zoom), 4);
  assert.equal(borner(2.03, zoom), 2);
  assert.equal(borner(1.26, { min: 0, max: 3, step: 0.5 }), 1.5);
});

test('capacités : JSON annoncé, nom tronqué sans casser le JSON', () => {
  const caps = { zoom: { min: 1, max: 8, step: 0.1 }, torch: true, exposureCompensation: { min: -2, max: 2, step: 0.5 }, focusMode: ['continuous', 'single-shot'] };
  const json = JSON.stringify(capacitesCamera(caps, 'x'.repeat(100)));
  const lu = lireInfoVideo(json);
  assert.deepEqual(lu.cam, { zoom: [1, 8], torch: true, ev: [-2, 2], focus: true, nom: 'x'.repeat(40) });
});

test('T_VIDEO_INFO : ancien format texte inchangé, JSON reconnu au premier caractère', () => {
  assert.deepEqual(lireInfoVideo('H.264 High 1280×720 60 i/s'), { texte: 'H.264 High 1280×720 60 i/s' });
  assert.deepEqual(lireInfoVideo('une seule caméra'), { texte: 'une seule caméra' });
  assert.deepEqual(lireInfoVideo('{pas du json'), { texte: '{pas du json' });
  assert.deepEqual(lireInfoVideo('{"autre":1}'), { texte: '{"autre":1}' });
});

test('commandes : rien n\'est affiché sans capacité annoncée, seulement ce qui existe', () => {
  assert.deepEqual(commandesVideo(null), { zoom: false, torche: false, mise: false, expo: false });
  assert.deepEqual(commandesVideo(lireInfoVideo('{"cam":{"zoom":[1,4],"torch":false,"ev":null,"focus":true,"nom":""}}').cam),
    { zoom: true, torche: false, mise: true, expo: false });
});

/** Piste factice : getCapabilities renvoie `caps`, applyConstraints enregistre (ou rejette si `rejet`). */
function pisteFactice(caps, rejet = false) {
  const appels = [];
  return {
    appels,
    getCapabilities: () => caps,
    applyConstraints: async (c) => { appels.push(c); if (rejet) throw new Error('refusé'); },
  };
}
const emetteurAvec = (piste) => {
  const e = new EmetteurVideo('0001', 0);
  e._flux = { getVideoTracks: () => [piste], getTracks: () => [] };
  return e;
};

test('émetteur : zoom borné aux capacités de la caméra', async () => {
  const piste = pisteFactice({ zoom: { min: 1, max: 4, step: 0.1 } });
  const e = emetteurAvec(piste);
  await e.reglerZoom(9);
  assert.deepEqual(piste.appels.at(-1), { advanced: [{ zoom: 4 }] });
  await e.reglerZoom(0.5);
  assert.deepEqual(piste.appels.at(-1), { advanced: [{ zoom: 1 }] });
});

test('émetteur : rien n\'est appliqué sans capacité, et un refus ne lève pas d\'erreur', async () => {
  const sans = pisteFactice({});
  await emetteurAvec(sans).reglerTorche(true);
  await emetteurAvec(sans).reglerZoom(2);
  assert.equal(sans.appels.length, 0);
  const refus = pisteFactice({ torch: true }, true);
  await assert.doesNotReject(emetteurAvec(refus).reglerTorche(true));
  assert.equal(refus.appels.length, 1);
});

test('émetteur : le zoom mémorisé est réappliqué à la caméra suivante (re-borné)', async () => {
  const e = new EmetteurVideo('0001', 0);
  await e.reglerZoom(3);
  const piste = pisteFactice({ zoom: { min: 1, max: 2, step: 0.1 } });
  e._flux = { getVideoTracks: () => [piste], getTracks: () => [] };
  await e._appliquer();
  assert.deepEqual(piste.appels, [{ advanced: [{ zoom: 2 }] }]);
});

test('émetteur : mise au point verrouillée seulement si la caméra sait « single-shot »', async () => {
  const piste = pisteFactice({ focusMode: ['continuous', 'single-shot'] });
  const e = emetteurAvec(piste);
  await e.reglerMise(true);
  assert.deepEqual(piste.appels.at(-1), { advanced: [{ focusMode: 'single-shot' }] });
  const pauvre = pisteFactice({ focusMode: ['continuous'] });
  await emetteurAvec(pauvre).reglerMise(true);
  assert.equal(pauvre.appels.length, 0);
});

test('émetteur : capacités annoncées une fois la caméra en service, et de nouveau au redémarrage d\'un poste', () => {
  const e = new EmetteurVideo('0001', 0);
  const annonces = [];
  e.addEventListener('capacites', (ev) => annonces.push(ev.detail));
  e._cap = '{"cam":{"zoom":null,"torch":false,"ev":null,"focus":false,"nom":""}}';
  e._annoncer();
  assert.deepEqual(annonces, [e._cap]);
});
