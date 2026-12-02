// Vidéo du relais : adaptation du débit, types de messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adapterDebit, TYPE_CLE, TYPE_DELTA, TYPE_CONFIG, niveauH264, codecsH264, debitDepart, debitMax } from '../js/relais-video.js';

test('débit : il baisse vite quand l\'envoi sature, remonte doucement après 4 s calmes, reste borné', () => {
  let r = adapterDebit(4_000_000, 200 * 1024, 0);
  assert.equal(r.debit, 2_800_000);
  assert.equal(r.calmes, 0);
  r = adapterDebit(4_000_000, 1000, 0);
  assert.deepEqual(r, { debit: 4_000_000, calmes: 1 });
  r = adapterDebit(4_000_000, 1000, 4);
  assert.equal(r.debit, 4_600_000);
  assert.equal(adapterDebit(16_000_000, 0, 10).debit, 16_000_000, 'plafond par défaut');
  assert.equal(adapterDebit(4_900_000, 0, 10, debitMax(720)).debit, 5_000_000, 'plafond du 720p : 5 Mbit/s');
  assert.equal(debitMax(1080), 10_000_000);
  assert.equal(adapterDebit(1_600_000, 500 * 1024, 0).debit, 1_500_000, 'plancher');
});

test('messages vidéo : types distincts du JPEG', () => {
  assert.ok(TYPE_CLE !== 0xff && TYPE_DELTA !== 0xff && TYPE_CLE !== TYPE_DELTA);
});

test('niveau H.264 : assez haut pour la taille et la cadence', () => {
  assert.equal(niveauH264(1280, 720, 30), '1F');
  assert.equal(niveauH264(1280, 720, 60), '28');
  assert.equal(niveauH264(1920, 1080, 30), '28');
  assert.equal(niveauH264(1920, 1080, 60), '2A');
  assert.deepEqual(codecsH264(1920, 1080, 30), ['avc1.640028', 'avc1.4D0028', 'avc1.42E028']); // High, Main, Baseline
});

test('débit de départ : plus haut en 1080p et en 60 i/s', () => {
  assert.ok(debitDepart(1080, 60) > debitDepart(1080, 30));
  assert.ok(debitDepart(1080, 30) > debitDepart(720, 60));
  assert.ok(debitDepart(720, 60) > debitDepart(720, 30));
  assert.equal(TYPE_CONFIG, 3);
});
