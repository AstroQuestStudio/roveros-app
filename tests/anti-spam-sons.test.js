// Klaxon qui se déclenche sans action : décodage strict des ordres de son, aucune trame audio/voix ne ressemble à un ordre
// de son, reproduction des doublons côté téléphone, et anti-spam (600 ms par id, 4 sons par seconde).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FiltreSons, FENETRE_DOUBLON_MS, PLAFOND_SONS_PAR_S } from '../js/sons-rover.js';
import { decoderSon, encoderSonJouer, encoderAudioEtat, T_SON, T_AUDIO_ETAT, T_VOIX_STAT } from '../js/relais-regles.js';
import { encoderPaquetAudio, CODEC } from '../js/micro-pc.js';
import { Relais } from '../js/relais.js';

function horloge(valeur) { return { t: valeur, lire() { return this.t; } }; }

test('anti-spam : un même son n’est pas relancé avant 600 ms, sauf « en plus »', () => {
  const h = horloge(0);
  const f = new FiltreSons({ horloge: () => h.t });
  assert.equal(FENETRE_DOUBLON_MS, 600);
  assert.equal(f.accepter('klaxon').ok, true);
  h.t = 300;
  assert.deepEqual(f.accepter('klaxon'), { ok: false, raison: 'doublon' });
  assert.equal(f.accepter('klaxon', true).ok, true, 'en plus explicite : accepté');
  h.t = 700;
  assert.equal(f.accepter('klaxon').ok, false, 'à 700 ms, le dernier klaxon a démarré à 300 ms : encore un doublon');
  h.t = 900;
  assert.equal(f.accepter('klaxon').ok, true, 'à 900 ms, 600 ms après le dernier départ : accepté');
  assert.equal(f.accepter('sirene').ok, true, 'un autre son n’est pas un doublon');
});

test('anti-spam : au plus 4 ordres de son par seconde, au total', () => {
  assert.equal(PLAFOND_SONS_PAR_S, 4);
  const h = horloge(0);
  const f = new FiltreSons({ horloge: () => h.t });
  for (const id of ['a', 'b', 'c', 'd']) assert.equal(f.accepter(id).ok, true);
  assert.deepEqual(f.accepter('e'), { ok: false, raison: 'cadence' });
  h.t = 1000;
  assert.equal(f.accepter('e').ok, true, 'une seconde plus tard, la fenêtre se libère');
});

test('téléphone : deux ordres « klaxon » identiques en 600 ms ne jouent qu’une fois, et chaque ordre est journalisé', async () => {
  const r = new Relais(() => null);
  const lignes = [];
  r.addEventListener('etat', (ev) => { if (/^son TEL/.test(ev.detail.message)) lignes.push(ev.detail.message); });
  r.sons.jouer = async () => true; // la lecture elle-même n’est pas l’objet du test
  r.haut = true;
  r._commandeSon(encoderSonJouer('klaxon', false));
  r._commandeSon(encoderSonJouer('klaxon', false));
  assert.equal(lignes.length, 2, 'une ligne par ordre');
  assert.match(lignes[0], /id=klaxon .* accepte$/);
  assert.match(lignes[1], /id=klaxon .* ignore doublon$/);
});

test('décodage strict : un ordre de son doit avoir la bonne longueur, une action connue et un identifiant valide', () => {
  assert.equal(decoderSon(Uint8Array.of(T_SON, 1, 0)), null, 'jouer sans identifiant');
  assert.equal(decoderSon(Uint8Array.of(T_SON, 9, 0, 0x6b)), null, 'action inconnue');
  assert.equal(decoderSon(Uint8Array.of(T_SON)), null, 'trame tronquée');
  assert.equal(decoderSon(Uint8Array.of(0xf6, 1, 0, 0x6b)), null, 'autre famille de trame');
  const ok = decoderSon(encoderSonJouer('klaxon', false));
  assert.deepEqual(ok, { action: 'jouer', id: 'klaxon', enPlus: false });
});

test('aucune trame audio, voix ou état ne commence par 0xF5 : pas d’ordre de son fantôme', () => {
  for (const codec of [CODEC.ULAW16, CODEC.OPUS48, CODEC.PCM16, CODEC.FIN]) {
    for (const trameMs of [60, 100]) {
      const p = encoderPaquetAudio(codec, 1234, new Uint8Array(8), trameMs);
      assert.notEqual(p[0], T_SON, `codec ${codec} / ${trameMs} ms`);
    }
  }
  assert.notEqual(encoderAudioEtat(true, true, true, true, true)[0], T_SON);
  assert.equal(encoderAudioEtat(true, true)[0], T_AUDIO_ETAT);
  assert.notEqual(T_VOIX_STAT, T_SON);
});
