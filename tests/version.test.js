// La version affichée dans l'application doit être celle du service worker (sinon le cache ne se renouvelle pas).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VERSION_APP } from '../js/version.js';

const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

test('js/version.js et sw.js annoncent la même version', () => {
  assert.match(sw, new RegExp(`const VERSION = 'roveros-${VERSION_APP}';`));
});

test('le service worker met en cache les fichiers du relais et de la version', () => {
  for (const f of ['js/relais.js', 'js/transport-relais.js', 'js/relais-rtc.js', 'js/relais-code.js', 'js/relais-regles.js', 'js/version.js']) assert.ok(sw.includes(`'${f}'`), f);
});
