// Tests du double flux audio (micro-pc.js, relais-mqtt.js) : relais séparé de la vidéo, contre-pression, régulation du débit,
// et des décisions pures de l'interface (bouton 🎤, erreurs micro, volume et mode mémorisés). Horloges et sockets injectés.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODEC, fautJeterAudio, RegulateurAudio, PALIERS_AUDIO, etatBoutonParler, messageErreurMicro, toucheEditable,
  lireVolumeVoix, ecrireVolumeVoix, lireModeParole, ecrireModeParole, VOLUME_VOIX_DEFAUT,
} from '../js/micro-pc.js';
import { SessionMqtt } from '../js/relais-mqtt.js';

// --- Contre-pression : l'audio ne fait jamais la queue ----------------------------------------------------------

test('contre-pression : jette quand plus de 300 ms d’audio attendent dans le socket, garde sinon', () => {
  // Opus 48 kbit/s = 6 000 o/s : seuil 1 800 octets. PCM 16 kHz = 32 000 o/s : seuil 9 600 octets.
  assert.equal(fautJeterAudio(1800, CODEC.OPUS48), false);
  assert.equal(fautJeterAudio(1801, CODEC.OPUS48), true);
  assert.equal(fautJeterAudio(9600, CODEC.PCM16), false);
  assert.equal(fautJeterAudio(9601, CODEC.PCM16), true);
  assert.equal(fautJeterAudio(0, CODEC.ULAW16), false);
});

function socketFaux(attente) {
  const envoyes = [];
  return { envoyes, canal: { ouvert: true, enAttente: attente, envoyer(p) { envoyes.push(p); return true; }, fermer() {} } };
}

test('contre-pression : la session audio jette les paquets qui s’accumulent, ne bloque jamais', () => {
  const s = new SessionMqtt({ role: 'poste', flux: 'audio', relais: [{ url: 'x' }] });
  const sock = socketFaux(5000); // 5 000 octets en attente : déjà plus de 300 ms d’Opus
  s.canaux = [{ ouvert: true, canal: sock.canal }];
  s.ouvert = true;
  const paquet = Uint8Array.of(0x01, 0, 1, 9, 9);
  assert.equal(s.envoyerAudio(paquet, CODEC.OPUS48), false);
  assert.equal(s.jetes, 1);
  assert.equal(sock.envoyes.length, 0, 'rien n’est empilé');
  sock.canal.enAttente = 0; // le socket se vide : l’envoi reprend
  assert.equal(s.envoyerAudio(paquet, CODEC.OPUS48), true);
  assert.equal(sock.envoyes.length, 1);
});

// --- Relais de la voix différent de celui de la vidéo -----------------------------------------------------------

test('relais audio : différent de la vidéo quand un autre relais est ouvert, sinon le même (socket séparé)', () => {
  const s = new SessionMqtt({ role: 'poste' });
  s.arrivees = [5, 3, 0, 4]; // HiveMQ, EMQX, Mosquitto, VPS3 ont livré
  assert.equal(s.relaisPourAudio(), 3, 'VPS3 d’abord');
  assert.equal(s.relaisPourAudio(3), 0, 'vidéo sur VPS3 : la voix prend HiveMQ');
  s.arrivees = [0, 0, 0, 4]; // seul VPS3 répond
  assert.equal(s.relaisPourAudio(3), 3, 'un seul relais utilisable : deux connexions séparées vers lui');
  s.arrivees = [0, 3, 0, 0]; // EMQX seul : jamais pour la voix, mais il reste le repli du code d’origine
  assert.equal(s.relaisPourAudio(), 0, 'sans relais de la liste : indice 0 par défaut');
});

// --- Régulation : dégradation puis remontée -----------------------------------------------------------------------

test('régulation : descend d’un palier par seconde si les commandes engorgent, remonte après 5 s saines', () => {
  let t = 0;
  const r = new RegulateurAudio({ horloge: () => t, sainS: 5 });
  assert.equal(r.pousser({ videoIps: 10 }).opusKbps, 48, 'départ : meilleure qualité');
  t = 1000; assert.equal(r.pousser({ videoIps: 10, commandesEngorgees: true }).palier, 1);
  t = 1500; assert.equal(r.pousser({ videoIps: 10, commandesEngorgees: true }).palier, 1, 'pas plus d’un palier par seconde');
  t = 2100; assert.equal(r.pousser({ videoIps: 10, commandesEngorgees: true }).palier, 2);
  t = 3200; assert.equal(r.pousser({ videoIps: 10, commandesEngorgees: true }).palier, 3);
  t = 4300; assert.equal(r.pousser({ videoIps: 10, commandesEngorgees: true }).palier, 3, 'plancher : palier le plus sobre');
  assert.equal(r.pousser({ videoIps: 10, commandesEngorgees: true }).coupeBruit, false, 'dernier palier : coupe-bruit désactivé');
  // Liaison saine : 5 s sans dégradation avant de remonter d’un palier
  t = 5000; r.pousser({ videoIps: 10 });
  t = 9000; assert.equal(r.pousser({ videoIps: 10 }).palier, 3, 'pas avant 5 s saines');
  t = 10100; assert.equal(r.pousser({ videoIps: 10 }).palier, 2, 'remonte après 5 s saines');
});

test('régulation : la vidéo qui chute sous 60 % de sa cadence de référence fait descendre l’audio', () => {
  let t = 0;
  const r = new RegulateurAudio({ horloge: () => t });
  r.pousser({ videoIps: 15 });
  t = 1000;
  assert.equal(r.pousser({ videoIps: 5 }).palier, 1, 'vidéo à 5 i/s sur une référence de 15 : l’audio passe à 24 kbit/s');
  assert.equal(PALIERS_AUDIO[0].opusKbps, 48);
});

// --- Décisions pures de l'interface ------------------------------------------------------------------------------

test('bouton 🎤 : vert prêt, rouge parle, grisé avec la raison (liaison, urgence, micro, téléphone, voie)', () => {
  assert.equal(etatBoutonParler({}).etat, 'impossible');
  assert.match(etatBoutonParler({}).raison, /liaison/);
  assert.match(etatBoutonParler({ liaison: true, urgence: true }).raison, /urgence/);
  assert.match(etatBoutonParler({ liaison: true, micro: 'refuse' }).raison, /refusé/);
  assert.match(etatBoutonParler({ liaison: true, micro: 'absent' }).raison, /aucun micro/);
  assert.match(etatBoutonParler({ liaison: true, micErreur: 'micro utilisé ailleurs' }).raison, /ailleurs/);
  assert.match(etatBoutonParler({ liaison: true, micro: 'accorde' }).raison, /voie/);
  assert.match(etatBoutonParler({ liaison: true, micro: 'accorde', voieOuverte: true }).raison, /téléphone/);
  assert.equal(etatBoutonParler({ liaison: true, micro: 'accorde', voieOuverte: true, telPret: true, codec: CODEC.OPUS48 }).etat, 'pret');
  assert.match(etatBoutonParler({ liaison: true, micro: 'accorde', voieOuverte: true, telPret: true, codec: CODEC.OPUS48 }).raison, /Opus/);
  assert.equal(etatBoutonParler({ liaison: true, micro: 'accorde', voieOuverte: true, telPret: true, parle: true }).etat, 'parle');
  assert.equal(etatBoutonParler({ liaison: true, micro: 'inconnu', voieOuverte: true, telPret: true }).etat, 'pret', 'micro pas encore autorisé : prêt, il demandera');
});

test('erreurs micro : chaque cause a son message clair', () => {
  assert.match(messageErreurMicro({ name: 'NotAllowedError' }), /autorisez/);
  assert.match(messageErreurMicro({ name: 'NotFoundError' }), /aucun micro/);
  assert.match(messageErreurMicro({ name: 'NotReadableError' }), /autre application/);
  assert.match(messageErreurMicro({ name: 'Bizarre', message: 'x' }), /x/);
});

test('saisie : M et 1 à 9 ne se déclenchent pas dans un champ de saisie, mais sur un bouton si', () => {
  assert.equal(toucheEditable({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(toucheEditable({ tagName: 'TEXTAREA' }), true);
  assert.equal(toucheEditable({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(toucheEditable({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(toucheEditable({ tagName: 'BUTTON' }), false);
  assert.equal(toucheEditable(null), false);
});

function stockageFaux({ casse = false, valeur = null } = {}) {
  const m = new Map();
  if (valeur !== null) m.set('roveros.voix.volume', valeur);
  return {
    getItem(k) { if (casse) throw new Error('stockage bloqué'); return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { if (casse) throw new Error('quota'); m.set(k, v); },
  };
}

test('volume de la voix : 0,8 par défaut, mémorisé, tolérant au stockage bloqué', () => {
  assert.equal(lireVolumeVoix(stockageFaux()), VOLUME_VOIX_DEFAUT);
  assert.equal(VOLUME_VOIX_DEFAUT, 1); // voix à 1,0 par défaut (avant : 0,8, partagé avec les sons)
  const s = stockageFaux();
  assert.equal(ecrireVolumeVoix(s, 0.5), true);
  assert.equal(lireVolumeVoix(s), 0.5);
  assert.equal(lireVolumeVoix(stockageFaux({ valeur: 'n’importe quoi' })), VOLUME_VOIX_DEFAUT);
  assert.equal(lireVolumeVoix(stockageFaux({ valeur: '7' })), 1, 'borné à 1');
  assert.equal(lireVolumeVoix(stockageFaux({ casse: true })), VOLUME_VOIX_DEFAUT, 'stockage qui lève : pas de plantage');
  assert.equal(ecrireVolumeVoix(stockageFaux({ casse: true }), 0.3), false);
  assert.equal(lireVolumeVoix(undefined), VOLUME_VOIX_DEFAUT);
});

test('mode du bouton 🎤 : maintenu par défaut, bascule mémorisée', () => {
  assert.equal(lireModeParole(stockageFaux()), 'maintenu');
  const s = stockageFaux();
  ecrireModeParole(s, 'bascule');
  assert.equal(lireModeParole(s), 'bascule');
  assert.equal(lireModeParole(stockageFaux({ casse: true })), 'maintenu');
});
