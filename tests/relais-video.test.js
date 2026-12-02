// Vidéo du relais : adaptation du débit, types de messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adapterDebit, TYPE_CLE, TYPE_DELTA } from '../js/relais-video.js';

test('débit : il baisse vite quand l\'envoi sature, remonte doucement après 4 s calmes, reste borné', () => {
  let r = adapterDebit(4_000_000, 200 * 1024, 0);
  assert.equal(r.debit, 2_800_000);
  assert.equal(r.calmes, 0);
  r = adapterDebit(4_000_000, 1000, 0);
  assert.deepEqual(r, { debit: 4_000_000, calmes: 1 });
  r = adapterDebit(4_000_000, 1000, 4);
  assert.equal(r.debit, 4_600_000);
  assert.equal(adapterDebit(8_000_000, 0, 10).debit, 8_000_000, 'plafond');
  assert.equal(adapterDebit(750_000, 500 * 1024, 0).debit, 700_000, 'plancher');
});

test('messages vidéo : types distincts du JPEG', () => {
  assert.ok(TYPE_CLE !== 0xff && TYPE_DELTA !== 0xff && TYPE_CLE !== TYPE_DELTA);
});
