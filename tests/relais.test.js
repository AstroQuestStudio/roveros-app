// Relais : code d'appairage, règles de sécurité, surveillance du silence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { encoderCode, decoderCode } from '../js/relais-code.js';
import { autoriserVersRover, manetteEnMarche, VeilleurSilence } from '../js/relais-regles.js';
import { compterCandidats } from '../js/relais-rtc.js';
import { encoderManette, encoderStop, encoderUrgence, encoderTexte, encoderMajDebut, encoderMajBloc, encoderPing, encoderEcho, encoderAller } from '../js/protocole.js';

const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=ice-ufrag:abcd\r\na=ice-pwd:0123456789012345678901\r\na=fingerprint:sha-256 AA:BB\r\na=candidate:1 1 udp 2113937151 7a3f1c52-aaaa-bbbb-cccc-0123456789ab.local 54321 typ host\r\na=candidate:2 1 udp 1677729535 81.2.3.4 54322 typ srflx\r\n';

test('code de relais : aller-retour et rejet des textes abîmés', async () => {
  const code = await encoderCode({ type: 'offer', sdp: SDP });
  assert.match(code, /^RV1\.o\.[A-Za-z0-9_-]+$/);
  assert.ok(code.length < SDP.length, 'le code est compressé');
  assert.deepEqual(await decoderCode(code), { type: 'offer', sdp: SDP });
  const rep = await encoderCode({ type: 'answer', sdp: SDP });
  assert.equal((await decoderCode(`  ${rep.slice(0, 20)}\n${rep.slice(20)}  `)).type, 'answer'); // retours à la ligne et espaces ignorés
  await assert.rejects(decoderCode('bonjour'), /code de relais/);
  await assert.rejects(decoderCode(code.slice(0, -6)), /abîmé/);
  await assert.rejects(encoderCode({ type: 'pranswer', sdp: SDP }), /invalide/);
});

test('candidats ICE : comptés par type, adresses masquées (mDNS) repérées', () => {
  assert.deepEqual(compterCandidats(SDP), { host: 1, srflx: 1, relay: 0, mdns: 1 });
});

test('règles : pilotage permis, mise à jour du firmware et commandes dangereuses refusées', () => {
  assert.ok(autoriserVersRover(encoderManette(50, 50, 0)));
  assert.ok(autoriserVersRover(encoderStop()));
  assert.ok(autoriserVersRover(encoderUrgence(true)));
  assert.ok(autoriserVersRover(encoderAller(1000, 2000)));
  assert.ok(autoriserVersRover(encoderPing(3)));
  assert.ok(autoriserVersRover(encoderEcho(Uint8Array.of(1, 2))));
  for (const ok of ['infos', 'materiel', 'journal', 'params', 'mode explorer', 'mode demo', 'liaison']) assert.ok(autoriserVersRover(encoderTexte(ok)), ok);
  for (const non of ['bootsel', 'maj', 'maj debut', '  BOOTSEL']) assert.ok(!autoriserVersRover(encoderTexte(non)), non);
  for (const ok of ['redemarrer', 'nom ROVER', 'veille', 'params sauver', 'param pwm_max 3600']) assert.ok(autoriserVersRover(encoderTexte(ok)), ok); // seule la mise à jour du firmware est bloquée
  assert.ok(!autoriserVersRover(encoderMajDebut(1000, 0x1234)));
  assert.ok(!autoriserVersRover(encoderMajBloc(0, Uint8Array.of(1, 2, 3))));
  assert.ok(!autoriserVersRover(Uint8Array.of(0x22)));
  assert.ok(!autoriserVersRover(Uint8Array.of(0x23, 0, 0, 0, 0)));
  assert.ok(!autoriserVersRover(Uint8Array.of(0x77, 1)), 'type inconnu');
  assert.ok(!autoriserVersRover(new Uint8Array(0)));
});

test('manette en marche : une consigne nulle n\'en est pas une', () => {
  assert.ok(manetteEnMarche(encoderManette(0, 40, 0)));
  assert.ok(!manetteEnMarche(encoderManette(0, 0, 0)));
});

test('silence du poste : arrêt une seule fois, seulement si une consigne de marche est en cours', () => {
  const v = new VeilleurSilence(350);
  assert.equal(v.verifier(1000), false, 'rien reçu : rien à arrêter');
  v.vu(encoderManette(0, 50, 0), 1000);
  assert.equal(v.verifier(1200), false, 'encore dans le délai');
  v.vu(encoderManette(0, 50, 0), 1250);
  assert.equal(v.verifier(1500), false, 'la dernière trame est récente');
  assert.equal(v.verifier(1700), true, 'plus de trame depuis plus de 350 ms');
  assert.equal(v.verifier(1800), false, 'l\'arrêt n\'est dit qu\'une fois');
  v.vu(encoderManette(0, 50, 0), 2000);
  assert.equal(v.verifier(2400), true, 'une nouvelle trame réarme la surveillance');
});

test('silence : un STOP ou une manette nulle désarme la surveillance (rien ne bouge, rien à arrêter)', () => {
  const v = new VeilleurSilence(350);
  v.vu(encoderManette(0, 50, 0), 0);
  v.vu(encoderStop(), 100);
  assert.equal(v.verifier(2000), false);
  v.vu(encoderManette(0, 50, 0), 3000);
  v.vu(encoderManette(0, 0, 0), 3100);
  assert.equal(v.verifier(5000), false);
});
