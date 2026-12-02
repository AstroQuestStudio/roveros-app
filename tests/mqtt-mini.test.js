// Client MQTT minimal : encodage des paquets, découpage d'un flux (paquets coupés ou collés), sujets de secours.
import test from 'node:test';
import assert from 'node:assert/strict';
import { encoderConnect, encoderSubscribe, encoderPublish, encoderPing, AnalyseurMqtt } from '../js/mqtt-mini.js';
import { sujetsSecours, empreinte } from '../js/relais-liaison.js';

test('CONNECT : en-tête MQTT 3.1.1, session propre, garde 30 s', () => {
  const p = encoderConnect('rv123', 30);
  assert.equal(p[0], 0x10);
  assert.deepEqual([...p.slice(2, 10)], [0, 4, 77, 81, 84, 84, 4, 2]); // « MQTT », niveau 4, clean session
  assert.deepEqual([...p.slice(10, 12)], [0, 30]);
  assert.equal(p[1], p.length - 2);
});

test('SUBSCRIBE et PING', () => {
  const s = encoderSubscribe(1, 'a/b');
  assert.equal(s[0], 0x82);
  assert.deepEqual([...s.slice(2, 4)], [0, 1]);
  assert.deepEqual([...s.slice(4, 9)], [0, 3, 97, 47, 98]);
  assert.equal(s.at(-1), 0); // QoS 0
  assert.deepEqual([...encoderPing()], [0xc0, 0]);
});

test('PUBLISH : aller-retour par l\'analyseur, charge binaire intacte, y compris plus de 127 octets', () => {
  const charge = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);
  const [p] = new AnalyseurMqtt().alimenter(encoderPublish('roveros/v1/x/tel', charge));
  assert.equal(p.type, 'publish');
  assert.equal(p.sujet, 'roveros/v1/x/tel');
  assert.deepEqual([...p.charge], [...charge]);
});

test('analyseur : paquets collés dans un message, paquet coupé en deux, réponses du relais', () => {
  const a = encoderPublish('t', Uint8Array.of(1, 2, 3));
  const b = encoderPublish('t', Uint8Array.of(9));
  const flux = new Uint8Array([...a, ...b]);
  const an = new AnalyseurMqtt();
  assert.equal(an.alimenter(flux).length, 2);
  const an2 = new AnalyseurMqtt();
  assert.equal(an2.alimenter(flux.slice(0, 5)).length, 0, 'paquet incomplet : on attend la suite');
  const suite = an2.alimenter(flux.slice(5));
  assert.deepEqual(suite.map((p) => [...p.charge]), [[1, 2, 3], [9]]);
  assert.deepEqual(new AnalyseurMqtt().alimenter(Uint8Array.of(0x20, 2, 0, 0)), [{ type: 'connack', code: 0 }]);
  assert.deepEqual(new AnalyseurMqtt().alimenter(Uint8Array.of(0x90, 3, 0, 1, 0)), [{ type: 'suback' }]);
  assert.deepEqual(new AnalyseurMqtt().alimenter(Uint8Array.of(0xd0, 0)), [{ type: 'pingresp' }]);
});

test('sujets de secours : croisés entre le téléphone et le poste, dérivés de l\'offre', async () => {
  const h = await empreinte('RV1.o.offre');
  assert.match(h, /^[0-9a-f]{24}$/);
  assert.notEqual(h, await empreinte('RV1.o.autre'));
  const t = sujetsSecours(h, 'telephone');
  const p = sujetsSecours(h, 'poste');
  assert.equal(t.emission, p.reception);
  assert.equal(t.reception, p.emission);
  assert.notEqual(t.emission, t.reception);
});
