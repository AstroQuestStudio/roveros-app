// SessionMqtt : séquence, doublons venus de plusieurs relais, première copie gardée.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionMqtt } from '../js/relais-mqtt.js';

function session() {
  const s = new SessionMqtt({ role: 'poste' });
  const recues = [];
  s.addEventListener('trame', (ev) => recues.push([...ev.detail]));
  return { s, recues };
}
const avecSeq = (seq, ...octets) => Uint8Array.from([seq >> 8, seq & 255, ...octets]);

test('contrôle : la même trame arrivée par trois relais n\'est livrée qu\'une fois, la première copie gagne', () => {
  const { s, recues } = session();
  s._recevoir(avecSeq(1, 0x81, 7), 1); // le relais n° 1 est le plus rapide
  s._recevoir(avecSeq(1, 0x81, 7), 0);
  s._recevoir(avecSeq(1, 0x81, 7), 2);
  s._recevoir(avecSeq(2, 0x81, 8), 0);
  assert.deepEqual(recues, [[0x81, 7], [0x81, 8]]);
  assert.equal(s.dernierRelais, 0, 'le relais qui a livré la dernière trame sert de relais vidéo');
  assert.deepEqual(s.arrivees, [2, 1, 1]);
});

test('contrôle : une trame trop courte est ignorée, la fenêtre de doublons est bornée', () => {
  const { s, recues } = session();
  s._recevoir(Uint8Array.of(0, 1), 0);
  assert.equal(recues.length, 0);
  for (let i = 0; i < 1000; i++) s._recevoir(avecSeq(i, 1), 0);
  assert.equal(recues.length, 1000);
  assert.ok(s._vus.size <= 256);
});

test('vidéo : pas de séquence, tout est livré tel quel', () => {
  const s = new SessionMqtt({ role: 'poste', flux: 'video', relais: ['wss://exemple/mqtt'] });
  const recues = [];
  s.addEventListener('trame', (ev) => recues.push(ev.detail.length));
  s._recevoir(Uint8Array.of(0xff, 0xd8, 1, 2), 0);
  s._recevoir(Uint8Array.of(0xff, 0xd8, 1, 2), 0);
  assert.deepEqual(recues, [4, 4]);
});

test('envoi : numéro de séquence en tête, faux si aucun relais n\'est ouvert', () => {
  const s = new SessionMqtt({ role: 'telephone' });
  assert.equal(s.envoyer(Uint8Array.of(1)), false);
  const vus = [];
  s.canaux = [
    { ouvert: true, indice: 0, canal: { envoyer: (p) => { vus.push([...p]); return true; }, enAttente: 0 } },
    { ouvert: false, indice: 1, canal: { envoyer: () => { throw new Error('ne doit pas être appelé'); }, enAttente: 0 } },
  ];
  assert.equal(s.envoyer(Uint8Array.of(9, 9)), true);
  assert.deepEqual(vus, [[0, 2, 9, 9]]); // (le premier envoi à vide a déjà pris le numéro 1)
});

test('relais de la vidéo : HiveMQ d abord, Mosquitto ensuite, EMQX (plafonné) en dernier', () => {
  const s = new SessionMqtt({ role: 'poste' });
  assert.equal(s.relaisPourVideo(), 0, 'rien reçu : HiveMQ');
  s.arrivees = [0, 50, 0];
  assert.equal(s.relaisPourVideo(), 1, 'EMQX seulement sil est le seul à avoir livré');
  s.arrivees = [0, 50, 20];
  assert.equal(s.relaisPourVideo(), 2);
  s.arrivees = [5, 50, 20];
  assert.equal(s.relaisPourVideo(), 0);
});
