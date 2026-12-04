// SessionMqtt : séquence, doublons venus de plusieurs relais, première copie gardée.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionMqtt, delaiReconnexion } from '../js/relais-mqtt.js';

function session() {
  const s = new SessionMqtt({ role: 'poste' });
  const recues = [];
  s.addEventListener('trame', (ev) => recues.push([...ev.detail]));
  return { s, recues };
}
const avecSeq = (seq, ...octets) => Uint8Array.from([7, seq >> 8, seq & 255, ...octets]); // 7 = identifiant de session

test('contrôle : la même trame arrivée par trois relais n\'est livrée qu\'une fois, la première copie gagne', () => {
  const { s, recues } = session();
  s._recevoir(avecSeq(1, 0x81, 7), 1); // le relais n° 1 est le plus rapide
  s._recevoir(avecSeq(1, 0x81, 7), 0);
  s._recevoir(avecSeq(1, 0x81, 7), 2);
  s._recevoir(avecSeq(2, 0x81, 8), 0);
  assert.deepEqual(recues, [[0x81, 7], [0x81, 8]]);
  assert.equal(s.dernierRelais, 0, 'le relais qui a livré la dernière trame sert de relais vidéo');
  assert.deepEqual(s.arrivees, [2, 1, 1, 0]);
});

test('contrôle : une trame trop courte est ignorée, la fenêtre de doublons est bornée', () => {
  const { s, recues } = session();
  s._recevoir(Uint8Array.of(7, 0, 1), 0);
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
  assert.deepEqual(vus.map((v) => v.slice(1)), [[0, 2, 9, 9]]); // (le premier envoi à vide a déjà pris le numéro 1)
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
  s.arrivees = [0, 50, 20, 9];
  assert.equal(s.relaisPourVideo(), 3, 'notre relais (VPS) passe avant Mosquitto public et EMQX');
});

test('reconnexion : délais croissants avec un peu de hasard, plafonnés à 30 s, jamais de rafale', () => {
  assert.ok(delaiReconnexion(0, 0.5) >= 550 && delaiReconnexion(0, 0.5) <= 650);
  assert.ok(delaiReconnexion(3, 0.5) > delaiReconnexion(1, 0.5));
  assert.ok(delaiReconnexion(20, 1) <= 30000 * 1.3);
  assert.ok(delaiReconnexion(20, 0) >= 30000 * 0.7);
  assert.ok(delaiReconnexion(-5, 0.5) >= 400, 'jamais de reconnexion immédiate');
  const d = [0, 1, 2, 3, 4, 5].map((n) => delaiReconnexion(n, 0.5));
  assert.deepEqual(d, [...d].sort((a, b) => a - b), 'croissants');
});

test('session reconstruite : numéros repartis de zéro, identifiant nouveau, rien jeté comme doublon', () => {
  const { s, recues } = session();
  for (let i = 1; i <= 5; i++) s._recevoir(Uint8Array.from([7, 0, i, i]), 0);
  s._recevoir(Uint8Array.from([7, 0, 3, 99]), 1); // vrai doublon de la même session : jeté
  assert.equal(recues.length, 5);
  s._recevoir(Uint8Array.from([42, 0, 1, 11]), 0); // l autre côté a reconstruit sa session : numéro 1 déjà vu avec l ancien identifiant
  s._recevoir(Uint8Array.from([42, 0, 2, 12]), 0);
  assert.deepEqual(recues.slice(5), [[11], [12]], 'la nouvelle session passe tout de suite');
});
