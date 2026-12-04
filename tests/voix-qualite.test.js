// Qualité de la voix (js/micro-pc.js, relais-regles.js) : codecs, relais, filtres, tampon adaptatif, dissimulation, fondus, mesure.
// Tout est pur ou à horloge injectée ; rien n'ouvre de micro ni d'AudioContext.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODEC, NOM_CODEC, encoderPaquetAudio, decoderPaquetAudio, TRAME_MS, TRAME_MS_LIMITE, choisirCodec, trameMsPourRelais,
  encoderPcm16, decoderPcm16, FiltreBiquad, limiteurDoux, dissimuler, GAINS_DISSIMULATION, pointsFonduEntree, pointsFonduSortie,
  TamponGigue, CONFIG_OPUS_VOIX, CONFIG_OPUS_BASE, contraintesMicro, pourcentPertes, debitKbps, resumeQualite, FREQ_OPUS,
} from '../js/micro-pc.js';
import { encoderVoixStat, decoderVoixStat, T_VOIX_STAT, encoderAudioEtat, decoderAudioEtat, AUDIO_BIT } from '../js/relais-regles.js';
import { RELAIS_MQTT } from '../js/mqtt-mini.js';

const proche = (a, b, tol = 1e-5) => Math.abs(a - b) <= tol;
const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
function sinus(freq, fs, n, amp = 1) {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / fs);
  return x;
}

// -- Paquets : durée dans l'en-tête, codec PCM et FIN --

test('paquet : la durée tient dans l’octet de codec ; 60 ms = valeur par défaut, 100 ms explicite', () => {
  const a = decoderPaquetAudio(encoderPaquetAudio(CODEC.PCM16, 7, Uint8Array.of(1, 2)));
  assert.equal(a.codec, CODEC.PCM16);
  assert.equal(a.trameMs, TRAME_MS);
  const b = decoderPaquetAudio(encoderPaquetAudio(CODEC.PCM16, 7, Uint8Array.of(1, 2), TRAME_MS_LIMITE));
  assert.equal(b.trameMs, 100);
  assert.equal(b.codec, CODEC.PCM16, 'le codec reste lisible avec la durée');
  assert.equal(b.seq, 7);
});

test('paquet : un ancien paquet (durée 0) vaut 60 ms ; un codec inconnu est refusé', () => {
  const ancien = Uint8Array.of(CODEC.ULAW16, 0, 1, 9, 9);
  assert.equal(decoderPaquetAudio(ancien).trameMs, TRAME_MS);
  assert.equal(decoderPaquetAudio(Uint8Array.of(0x0c, 0, 1, 5)), null, 'codec 12 inconnu');
});

test('paquet FIN : fin de parole, sans charge, lu même vide', () => {
  const fin = decoderPaquetAudio(encoderPaquetAudio(CODEC.FIN, 42, new Uint8Array(0)));
  assert.equal(fin.codec, CODEC.FIN);
  assert.equal(fin.seq, 42);
  assert.equal(fin.charge.length, 0);
});

test('codecs : Opus, PCM ou µ-law selon ce que le téléphone décode', () => {
  assert.equal(choisirCodec({ opus: true, pcm: true }), CODEC.OPUS48);
  assert.equal(choisirCodec({ opus: false, pcm: true }), CODEC.PCM16, 'sans Opus : PCM 16 bits, pas µ-law');
  assert.equal(choisirCodec({ opus: false, pcm: false }), CODEC.ULAW16, 'ancien téléphone sans PCM : µ-law seulement');
  assert.match(NOM_CODEC[CODEC.PCM16], /16 bits/);
});

test('relais : VPS3 et HiveMQ en 60 ms ; les autres (Mosquitto) en 100 ms', () => {
  assert.equal(trameMsPourRelais(3), TRAME_MS);
  assert.equal(trameMsPourRelais(0), TRAME_MS);
  assert.equal(trameMsPourRelais(2), TRAME_MS_LIMITE);
  assert.equal(RELAIS_MQTT[3].includes('sslip.io'), true, 'l’indice 3 est bien notre relais');
});

test('PCM 16 bits : aller-retour fidèle à 1/32768 près, bornes respectées', () => {
  const x = Float32Array.from([0, 0.5, -0.5, 0.123, -0.876, 1, -1, 2, -3]);
  const y = decoderPcm16(encoderPcm16(x));
  assert.equal(y.length, x.length);
  for (let i = 0; i < 7; i++) assert.ok(Math.abs(y[i] - Math.max(-1, Math.min(1, x[i]))) < 1e-4, `échantillon ${i}`);
  assert.equal(encoderPcm16(x).length, 2 * x.length, '2 octets par échantillon');
});

// -- Configuration de l'émission et du micro --

test('Opus voix : 48 kbit/s, VoIP parole, FEC ; repli sans les options', () => {
  assert.equal(CONFIG_OPUS_VOIX.bitrate, 48000);
  assert.equal(CONFIG_OPUS_VOIX.sampleRate, FREQ_OPUS);
  assert.equal(CONFIG_OPUS_VOIX.opus.complexity, 9);
  assert.equal(CONFIG_OPUS_VOIX.opus.useinbandfec, true);
  assert.equal(CONFIG_OPUS_VOIX.opus.frameDuration, 20000);
  assert.equal(CONFIG_OPUS_BASE.bitrate, 48000);
  assert.equal(CONFIG_OPUS_BASE.opus, undefined, 'le repli n’a pas les options');
});

test('micro : écho, bruit, gain automatique activés ; mono et 48 kHz demandés (souhaités)', () => {
  const c = contraintesMicro(true);
  assert.equal(c.echoCancellation, true);
  assert.equal(c.noiseSuppression, true);
  assert.equal(c.autoGainControl, true);
  assert.deepEqual(c.channelCount, { ideal: 1 });
  assert.deepEqual(c.sampleRate, { ideal: 48000 });
  const repli = contraintesMicro(false);
  assert.equal(repli.channelCount, undefined, 'repli : sans contraintes de format (pas d’erreur « overconstrained »)');
  assert.equal(repli.echoCancellation, true);
});

// -- Filtres --

test('passe-haut 80 Hz : la composante continue disparaît, 1 kHz passe', () => {
  const continu = new Float32Array(48000).fill(1);
  const hp = new FiltreBiquad('highpass', 80, 48000);
  const s = hp.traiter(continu);
  assert.ok(Math.abs(s[s.length - 1]) < 0.01, `continu résiduel ${s[s.length - 1]}`);
  const h2 = new FiltreBiquad('highpass', 80, 48000);
  const sin = sinus(1000, 48000, 48000 / 2);
  const out = h2.traiter(sin).subarray(2400);
  const ratio = rms(out) / rms(sin.subarray(2400));
  assert.ok(ratio > 0.95 && ratio < 1.05, `gain à 1 kHz ${ratio}`);
});

test('passe-bas 7 kHz (avant 16 kHz) : 1 kHz passe, 15 kHz est très atténué', () => {
  const bas = new FiltreBiquad('lowpass', 7000, 48000);
  const sin = sinus(1000, 48000, 24000);
  const r1 = rms(bas.traiter(sin).subarray(2400)) / rms(sin.subarray(2400));
  assert.ok(r1 > 0.95 && r1 < 1.05, `gain à 1 kHz ${r1}`);
  const haut = new FiltreBiquad('lowpass', 7000, 48000);
  const sin15 = sinus(15000, 48000, 24000);
  const r2 = rms(haut.traiter(sin15).subarray(2400)) / rms(sin15.subarray(2400));
  assert.ok(r2 < 0.4, `15 kHz doit être atténué, gain ${r2}`);
});

// -- Limiteur qui ne distord pas --

test('limiteur doux : linéaire sous le seuil, jamais au-dessus de 1, continu au seuil', () => {
  const doux = limiteurDoux(Float32Array.from([0.5, -0.5, 0.69, -0.69]));
  assert.deepEqual(Array.from(doux, (v) => +v.toFixed(6)), [0.5, -0.5, 0.69, -0.69], 'sous 0,7 : inchangé');
  const fort = limiteurDoux(Float32Array.from([0.9, -0.9, 5, -5, 100]));
  for (const v of fort) assert.ok(Math.abs(v) <= 1, `dépassement ${v}`);
  assert.equal(Math.sign(fort[1]), -1);
  const pres = limiteurDoux(Float32Array.from([0.7, 0.7 + 1e-6]));
  assert.ok(proche(pres[0], 0.7, 1e-6) && proche(pres[1], 0.7, 1e-5), 'continu au seuil');
  const croissant = limiteurDoux(Float32Array.from([0.8, 1, 2, 4]));
  for (let i = 1; i < croissant.length; i++) assert.ok(croissant[i] > croissant[i - 1], 'monotone');
});

// -- Dissimulation de perte et fondus --

test('dissimulation : trames manquantes = fin du dernier morceau, atténuée puis silence', () => {
  const dernier = Float32Array.from([0, 0.2, 0.4, 0.6, 0.8, 1.0]);
  const s = dissimuler(dernier, 4, 3);
  assert.equal(s.length, 12);
  // queue : [0.6, 0.8, 1.0] répétée avec les gains 0,7 / 0,4 / 0,15 puis silence
  const attendu = [0.42, 0.56, 0.7, 0.24, 0.32, 0.4, 0.09, 0.12, 0.15, 0, 0, 0];
  attendu.forEach((v, i) => assert.ok(proche(s[i], v, 1e-5), `i=${i} ${s[i]} ≠ ${v}`));
  assert.deepEqual(GAINS_DISSIMULATION, [0.7, 0.4, 0.15]);
});

test('dissimulation : rien à répéter = silence ; morceau court = répété en boucle', () => {
  assert.equal(dissimuler(null, 2, 3).every((v) => v === 0), true);
  const court = dissimuler(Float32Array.from([0.5]), 1, 3);
  assert.deepEqual(Array.from(court, (v) => +v.toFixed(5)), [0.35, 0.35, 0.35]);
});

test('fondus : 5 ms en entrée (0 -> 1) et en sortie (1 -> 0)', () => {
  const e = pointsFonduEntree(1);
  assert.ok(proche(e[0].t, 1, 1e-9) && e[0].v === 0 && proche(e[1].t, 1.005, 1e-9) && e[1].v === 1);
  const s = pointsFonduSortie(2);
  assert.ok(proche(s[0].t, 1.995, 1e-9) && s[0].v === 1 && s[1].t === 2 && s[1].v === 0);
});

// -- Tampon adaptatif --

test('tampon adaptatif : 80 ms au départ, monte de 20 ms à chaque paquet en retard, plafonné à 200 ms', () => {
  const g = new TamponGigue();
  const p = g.arriver(0, 10);
  assert.ok(proche(p.quand, 10.08, 1e-9), `premier paquet à ${p.quand}`);
  g.arriver(1, 10.06);
  g.arriver(2, 10.12);
  assert.deepEqual(g.arriver(0, 10.13), { action: 'jeter', raison: 'retard' }); // seq 0 arrive après 2
  assert.ok(proche(g.tamponS, 0.1, 1e-9), `tampon après retard ${g.tamponS}`);
  // des retards répétés : le tampon monte, mais jamais au-delà de 200 ms
  const h = new TamponGigue();
  h.arriver(10, 0); h.arriver(11, 0.06);
  for (let i = 0; i < 30; i++) h.arriver(5 + i, 0.07);
  assert.ok(proche(h.tamponS, 0.2, 1e-9), `plafond atteint ${h.tamponS}`);
});

test('tampon adaptatif : redescend de 10 ms après 3 s sans incident, jamais sous 80 ms', () => {
  const g = new TamponGigue();
  g.tamponS = 0.2;
  let t = 0;
  for (let i = 0; i < 400; i++) { g.arriver(i, t); t += 0.06; } // 24 s de flux à l'heure
  assert.ok(g.tamponS < 0.2, `doit redescendre, vaut ${g.tamponS}`);
  assert.ok(g.tamponS >= 0.08 - 1e-9, `jamais sous le minimum, vaut ${g.tamponS}`);
  for (let i = 400; i < 2000; i++) { g.arriver(i, t); t += 0.06; } // longtemps à l'heure : le minimum
  assert.ok(proche(g.tamponS, 0.08, 1e-9), `minimum atteint, vaut ${g.tamponS}`);
});

test('tampon : un trou de numéros rapporte les trames manquantes (pertes) pour la dissimulation', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  g.arriver(0, 0);
  g.arriver(1, 0.06);
  const p = g.arriver(4, 0.2);
  assert.equal(p.pertes, 2);
  assert.equal(p.recaler, false);
  const r = g.arriver(5, 0.26);
  assert.equal(r.pertes, 0, 'paquet suivant à l’heure : rien à dissimuler');
});

test('tampon : un silence qui vide la file recale (pas de dissimulation après un vrai silence)', () => {
  const g = new TamponGigue();
  g.arriver(0, 0);
  const p = g.arriver(1, 5);
  assert.equal(p.recaler, true);
  assert.equal(p.pertes, 0);
});

test('tampon : un paquet de 100 ms avance la ligne de temps de 100 ms', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  const a = g.arriver(0, 0, 0.1);
  const b = g.arriver(1, 0.1, 0.1);
  assert.ok(proche(b.quand - a.quand, 0.1, 1e-9));
});

test('tampon : statistiques avec le tampon courant en millisecondes', () => {
  const g = new TamponGigue();
  g.arriver(0, 0);
  const s = g.statistiques();
  assert.equal(s.tamponMs, 80);
  assert.equal(s.recues, 1);
});

// -- Mesure : pertes, débit, lignes du panneau, trame du téléphone --

test('mesure : pourcentage de pertes et débit', () => {
  assert.equal(pourcentPertes(5, 95), 5);
  assert.equal(pourcentPertes(0, 0), 0);
  assert.equal(debitKbps(0, 6000, 1), 48);
  assert.equal(debitKbps(100, 50, 1), 0, 'jamais négatif');
});

test('panneau : lignes lisibles pour l’émission, le téléphone et la réception', () => {
  const lignes = resumeQualite({
    emis: { codec: CODEC.PCM16, trameMs: 60, kbps: 250, relais: 3 },
    tel: { recus: 900, pertes: 30, retards: 2, tamponMs: 120, codec: CODEC.PCM16 },
    recu: { codec: CODEC.OPUS48, recus: 95, pertes: 5, retards: 0, tamponMs: 80 },
  });
  assert.equal(lignes.length, 3);
  assert.match(lignes[0], /PCM 16 bits 16 kHz.*60 ms.*17 msg\/s.*250 kbit\/s.*VPS3/);
  assert.match(lignes[1], /900 paquets, 30 perdus \(3 %\).*tampon 120 ms/);
  assert.match(lignes[2], /Reçu du téléphone : 95 paquets, 5 perdus \(5 %\)/);
  assert.match(resumeQualite({ emis: { codec: CODEC.OPUS48, trameMs: 100, kbps: 40, relais: 2 } })[0], /10 msg\/s.*Mosquitto/);
  assert.deepEqual(resumeQualite({}), []);
});

test('trame de mesure : aller-retour, inconnu accepté, trame tronquée refusée', () => {
  const t = encoderVoixStat({ codec: CODEC.PCM16, tamponMs: 120, recus: 500, pertes: 7, retards: 2 });
  assert.equal(t[0], T_VOIX_STAT);
  assert.equal(T_VOIX_STAT, 0xf9);
  assert.deepEqual(decoderVoixStat(t), { codec: CODEC.PCM16, tamponMs: 120, recus: 500, pertes: 7, retards: 2 });
  assert.equal(decoderVoixStat(encoderVoixStat({ recus: 70000 })).recus, 65535, 'plafond 16 bits');
  assert.equal(decoderVoixStat(encoderVoixStat({})).codec, null, 'codec inconnu');
  assert.equal(decoderVoixStat(Uint8Array.of(T_VOIX_STAT, 1, 2)), null);
});

test('état audio : le bit PCM est annoncé et relu sans toucher aux autres bits', () => {
  assert.equal(AUDIO_BIT.PCM, 8);
  const e = decoderAudioEtat(encoderAudioEtat(true, true, true, true));
  assert.deepEqual(e, { hautParleur: true, micro: true, opus: true, pcm: true, voie: false });
  assert.equal(decoderAudioEtat(encoderAudioEtat(false, false, false)).pcm, false, 'ancien téléphone : pas de PCM');
});
