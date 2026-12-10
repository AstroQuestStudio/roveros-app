import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { famillePlateforme, capacites, messageSansBluetooth, limitesPoste } from '../js/capacites.js';

const UA_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const UA_IPHONE_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1';
const UA_IPAD_BUREAU = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-S721B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';
const UA_WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// Environnements simulés : seul ce qui est déclaré existe.
const iphone = (extra = {}) => ({
  navigator: { userAgent: UA_IPHONE, maxTouchPoints: 5, mediaDevices: { getUserMedia() {} }, wakeLock: {} },
  isSecureContext: true, WebSocket: class {}, AudioContext: class {}, ...extra,
});
const android = (extra = {}) => ({
  navigator: {
    userAgent: UA_ANDROID, maxTouchPoints: 5, bluetooth: { requestDevice() {} }, mediaDevices: { getUserMedia() {} }, wakeLock: {}, vibrate() {},
  },
  isSecureContext: true, WebSocket: class {}, AudioContext: class {}, VideoDecoder: class {}, EncodedVideoChunk: class {},
  AudioEncoder: class {}, AudioDecoder: class {}, AudioData: class {}, ...extra,
});

test('famille : iPhone, iPhone sous Chrome, iPad qui se présente comme un Mac, Android, Windows', () => {
  assert.equal(famillePlateforme({ navigator: { userAgent: UA_IPHONE } }), 'ios');
  assert.equal(famillePlateforme({ navigator: { userAgent: UA_IPHONE_CHROME } }), 'ios');
  assert.equal(famillePlateforme({ navigator: { userAgent: UA_IPAD_BUREAU, maxTouchPoints: 5 } }), 'ios');
  assert.equal(famillePlateforme({ navigator: { userAgent: UA_IPAD_BUREAU, maxTouchPoints: 0 } }), 'bureau'); // un vrai Mac
  assert.equal(famillePlateforme({ navigator: { userAgent: UA_ANDROID } }), 'android');
  assert.equal(famillePlateforme({ navigator: { userAgent: UA_WINDOWS } }), 'bureau');
  assert.equal(famillePlateforme({ navigator: {} }), 'inconnu');
  assert.equal(famillePlateforme({}), 'inconnu');
});

test('iPhone : pas de Bluetooth donc pas de relais, mais le poste de contrôle est possible', () => {
  const c = capacites(iphone());
  assert.equal(c.famille, 'ios');
  assert.equal(c.bluetooth, false);
  assert.equal(c.relayer, false);
  assert.equal(c.piloter, true);
  assert.equal(c.micro, true);
});

test('Android Chrome : Bluetooth, relais possible, H.264 et Opus', () => {
  const c = capacites(android());
  assert.equal(c.bluetooth, true);
  assert.equal(c.relayer, true);
  assert.equal(c.video, 'h264');
  assert.equal(c.voix, 'opus');
  assert.equal(c.vibration, true);
});

test('sans WebCodecs : vidéo « sans-h264 » (JPEG seulement) et voix en PCM', () => {
  const c = capacites(iphone());
  assert.equal(c.video, 'sans-h264');
  assert.equal(c.voix, 'pcm');
});

test('page sans https : micro indisponible et relais impossible même avec le Bluetooth', () => {
  const c = capacites(android({ isSecureContext: false }));
  assert.equal(c.micro, false);
  assert.equal(c.relayer, false);
  assert.ok(limitesPoste(c).some((l) => /https/.test(l)));
});

test('bandeau sans Bluetooth : iPhone recommandé vers le poste, texte sans renvoi vers Chrome seul', () => {
  const m = messageSansBluetooth(capacites(iphone()));
  assert.equal(m.recommande, 'poste');
  assert.match(m.texte, /iPhone/);
  assert.match(m.texte, /Poste de contrôle/);
  assert.match(m.texte, /Android/); // le relais posé sur le rover reste un Android
});

test('bandeau sans Bluetooth : navigateur de bureau (Firefox) aussi orienté vers le poste', () => {
  const m = messageSansBluetooth(capacites({ navigator: { userAgent: UA_WINDOWS }, WebSocket: class {} }));
  assert.equal(m.recommande, 'poste');
  assert.match(m.texte, /Chrome/);
});

test('avec le Bluetooth, aucun bandeau', () => {
  assert.equal(messageSansBluetooth(capacites(android())), null);
});

test('limites du poste : iPhone prévenu du plein écran par l\'écran d\'accueil et de la suspension en arrière-plan', () => {
  const l = limitesPoste(capacites(iphone())).join('\n');
  assert.match(l, /écran d'accueil/);
  assert.match(l, /arrière-plan/);
  assert.match(l, /H\.264/);
  assert.match(l, /PCM/);
});

test('limites du poste : Android complet, rien à signaler', () => {
  assert.deepEqual(limitesPoste(capacites(android())), []);
});

test('rien ne dépend de window à l\'import : le module se charge sous Node et lit l\'environnement passé', () => {
  assert.doesNotThrow(() => capacites({}));
  assert.doesNotThrow(() => capacites());
});

test('le service worker met capacites.js en cache (hors ligne)', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.ok(sw.includes("'js/capacites.js'"));
});
