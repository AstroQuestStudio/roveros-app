// Tests de la voix dans les deux sens (js/micro-pc.js) : paquets, numéros de séquence, µ-law, traitement du signal, tampon
// anti-gigue, anti-larsen, prise de parole, trames de service (relais-regles.js), voie audio (relais-liaison.js), coupures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODEC, ENTETE_AUDIO, SEQ_MOD, encoderPaquetAudio, decoderPaquetAudio, avanceSeq, ecartSeq, estEnRetard,
  encoderTramesOpus, decoderTramesOpus, ulawCodeEchantillon, ulawDecodeOctet, encoderUlaw, decoderUlaw,
  reechantillonner, appliquerGain, limiteur, niveauRms, niveauAffiche, Decoupeur, TamponGigue, SemiDuplex,
  PriseDeParole, ControleurMicroPc,
} from '../js/micro-pc.js';
import {
  T_SON, T_AUDIO, T_AUDIO_ETAT, encoderSonJouer, encoderSonArreter, encoderSonVolume, decoderSon,
  encoderAudioOuvrir, encoderAudioFermer, encoderAudioEcoute, decoderAudio, encoderAudioEtat, decoderAudioEtat,
  autoriserVersRover, AUDIO_BIT,
} from '../js/relais-regles.js';
import { sujetsAudio } from '../js/relais-liaison.js';
import { T } from '../js/protocole.js';

test('paquet audio : aller-retour du codec, de la séquence et de la charge', () => {
  const charge = Uint8Array.from([1, 2, 3, 250]);
  const p = encoderPaquetAudio(CODEC.OPUS48, 0x1234, charge);
  assert.equal(p.length, ENTETE_AUDIO + 4);
  const lu = decoderPaquetAudio(p);
  assert.equal(lu.codec, CODEC.OPUS48);
  assert.equal(lu.seq, 0x1234);
  assert.deepEqual([...lu.charge], [1, 2, 3, 250]);
});

test('paquet audio : un paquet trop court ou un codec inconnu est ignoré', () => {
  assert.equal(decoderPaquetAudio(Uint8Array.of(0, 0, 1)), null); // pas de charge
  assert.equal(decoderPaquetAudio(Uint8Array.of(9, 0, 1, 5)), null); // codec inconnu
  assert.equal(decoderPaquetAudio(null), null);
});

test('séquence 16 bits : le débordement à 65535 reste dans l’ordre (65535 suivi de 0)', () => {
  assert.equal(avanceSeq(65535), 0);
  assert.equal(ecartSeq(65535, 0), 1);
  assert.equal(ecartSeq(65535, 1), 2);
  assert.equal(estEnRetard(65535, 0), false);
  assert.equal(ecartSeq(5, 3), SEQ_MOD - 2); // 3 est en retard sur 5
  assert.equal(estEnRetard(5, 3), true);
  assert.equal(ecartSeq(10, 12), 2); // deux trames manquantes
});

test('Opus : plusieurs trames regroupées dans un même paquet, et relues à l’identique', () => {
  const trames = [Uint8Array.from([1, 2]), Uint8Array.from([9]), Uint8Array.from([7, 7, 7])];
  const charge = encoderTramesOpus(trames);
  const lues = decoderTramesOpus(charge);
  assert.equal(lues.length, 3);
  assert.deepEqual([...lues[0]], [1, 2]);
  assert.deepEqual([...lues[2]], [7, 7, 7]);
});

test('Opus : une charge incohérente (longueur qui dépasse) est refusée', () => {
  assert.equal(decoderTramesOpus(Uint8Array.from([2, 0, 5, 1])), null);
  assert.equal(decoderTramesOpus(Uint8Array.from([])), null);
});

test('µ-law : chaque échantillon revient à peu près à sa valeur (erreur bornée)', () => {
  for (let x = -32000; x <= 32000; x += 37) {
    const d = ulawDecodeOctet(ulawCodeEchantillon(x));
    assert.ok(Math.abs(d - x) <= 0.035 * Math.abs(x) + 8, `x=${x} relu ${d}`);
  }
});

test('µ-law : symétrie des signes et silence codé au centre', () => {
  for (const x of [100, 1000, 9000, 30000]) {
    assert.equal(ulawDecodeOctet(ulawCodeEchantillon(-x)), -ulawDecodeOctet(ulawCodeEchantillon(x)));
  }
  assert.ok(Math.abs(ulawDecodeOctet(ulawCodeEchantillon(0))) <= 8);
});

test('µ-law : le décodage est monotone (plus l’échantillon est grand, plus la valeur relue l’est)', () => {
  let prec = -Infinity;
  for (let x = -32000; x <= 32000; x += 250) {
    const d = ulawDecodeOctet(ulawCodeEchantillon(x));
    assert.ok(d >= prec, `recul à x=${x}`);
    prec = d;
  }
});

test('µ-law en flottants : aller-retour sur un signal, un octet par échantillon', () => {
  const src = Float32Array.from({ length: 200 }, (_, i) => 0.5 * Math.sin(i / 5));
  const octets = encoderUlaw(src);
  assert.equal(octets.length, src.length);
  const back = decoderUlaw(octets);
  for (let i = 0; i < src.length; i++) assert.ok(Math.abs(back[i] - src[i]) <= 0.035 * Math.abs(src[i]) + 0.001);
});

test('rééchantillonnage : 48 kHz vers 16 kHz donne le tiers des échantillons, un ton reste voisin', () => {
  const src = new Float32Array(960);
  for (let i = 0; i < src.length; i++) src[i] = Math.sin((2 * Math.PI * 440 * i) / 48000);
  const r = reechantillonner(src, 48000, 16000);
  assert.equal(r.length, 320);
  assert.ok(Math.abs(r[10] - Math.sin((2 * Math.PI * 440 * 30) / 48000)) < 0.05);
  assert.equal(reechantillonner(src, 48000, 48000).length, 960);
});

test('gain : 0 coupe, 0,5 divise par deux, et une valeur hors plage est bornée', () => {
  const s = Float32Array.from([0.8, -0.4]);
  assert.deepEqual([...appliquerGain(s, 0)].map((x) => x + 0), [0, 0]); // + 0 : -0 devient 0
  assert.deepEqual([...appliquerGain(s, 0.5)].map((x) => Number(x.toFixed(4))), [0.4, -0.2]);
  assert.deepEqual([...appliquerGain(s, 7)].map((x) => Number(x.toFixed(4))), [0.8, -0.4]);
});

test('limiteur : aucun échantillon ne dépasse le plafond, même saturé ; un petit signal passe presque tel quel', () => {
  const fort = Float32Array.from([5, -5, 0.3, 1]);
  const sortie = limiteur(fort, 0.8);
  for (const y of sortie) assert.ok(Math.abs(y) <= 0.8 + 1e-9);
  assert.ok(Math.abs(limiteur(Float32Array.from([0.05]), 0.8)[0] - 0.05) < 0.001);
});

test('niveau : RMS d’un silence et d’un signal, et échelle affichée de −60 à 0 dB', () => {
  assert.equal(niveauRms(new Float32Array(100)), 0);
  assert.ok(Math.abs(niveauRms(Float32Array.from([0.5, -0.5])) - 0.5) < 1e-9);
  assert.equal(niveauAffiche(0), 0);
  assert.ok(Math.abs(niveauAffiche(1) - 1) < 1e-9);
  assert.ok(niveauAffiche(0.01) > 0 && niveauAffiche(0.01) < 1); // −40 dB : dans l’échelle
});

test('découpe : des blocs de 2048 donnent des trames de 960 ; le reste attend le bloc suivant', () => {
  const d = new Decoupeur(960);
  const a = d.pousser(new Float32Array(2048));
  assert.equal(a.length, 2);
  assert.equal(a[0].length, 960);
  assert.equal(d.reste.length, 2048 * 1 - 1920);
  const b = d.pousser(new Float32Array(2048));
  assert.equal(b.length, 2); // 128 + 2048 = 2176 → 2 trames, reste 256
});

test('tampon : premier paquet joué après 120 ms, puis une trame toutes les 60 ms', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  const p1 = g.arriver(0, 10);
  assert.equal(p1.action, 'jouer');
  assert.ok(Math.abs(p1.quand - 10.12) < 1e-9);
  assert.equal(p1.recaler, true);
  const p2 = g.arriver(1, 10.06);
  assert.ok(Math.abs(p2.quand - 10.18) < 1e-9);
  assert.equal(p2.recaler, false);
});

test('tampon : un trou de deux numéros laisse deux trames de silence sur la ligne de temps', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  g.arriver(0, 0); // quand 0,12 ; fin 0,18
  g.arriver(1, 0.06); // quand 0,18 ; fin 0,24
  const p = g.arriver(4, 0.2); // 2 et 3 manquent : deux trames de silence (0,12 s), quand = 0,36
  assert.equal(g.stats.pertes, 2);
  assert.equal(p.recaler, false);
  assert.ok(Math.abs(p.quand - 0.36) < 1e-9, `quand=${p.quand}`);
});

test('tampon : un paquet en retard (déjà passé) est jeté', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  g.arriver(10, 0);
  g.arriver(11, 0.06);
  const r = g.arriver(5, 0.07);
  assert.deepEqual(r, { action: 'jeter', raison: 'retard' });
  assert.equal(g.stats.retards, 1);
});

test('tampon : un silence trop long vide la file, on rebâtit le tampon (recaler = true)', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  g.arriver(0, 0);
  g.arriver(1, 0.06);
  const p = g.arriver(2, 5); // 5 s plus tard : la file est vide
  assert.equal(p.recaler, true);
  assert.ok(Math.abs(p.quand - 5.12) < 1e-9);
  assert.equal(g.stats.sousTirages, 1);
});

test('tampon : un retard accumulé (rafale) au-delà de 200 ms est jeté : on recale au tampon', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  let dernier = null;
  for (let i = 0; i < 6; i++) dernier = g.arriver(i, 0); // six paquets reçus d'un coup
  assert.ok(g.stats.rattrapages >= 1, 'un rattrapage doit avoir eu lieu');
  assert.ok(dernier.quand <= 0.12 + 0.2, `quand=${dernier.quand} ne doit pas s’éloigner indéfiniment`);
});

test('tampon : un saut de numéros trop grand recale tout, sans silence énorme', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  g.arriver(0, 0);
  const r = g.arriver(500, 0.06);
  assert.equal(r.recaler, true);
  assert.equal(g.stats.recalages, 1);
});

test('tampon : la séquence passe le débordement à 65535 sans perte ni retard', () => {
  const g = new TamponGigue({ tamponS: 0.12, adaptatif: false });
  g.arriver(65534, 0);
  g.arriver(65535, 0.06);
  const r = g.arriver(0, 0.12);
  assert.equal(r.action, 'jouer');
  assert.equal(g.stats.pertes, 0);
  assert.equal(g.stats.retards, 0);
});

test('anti-larsen : la voix de l’autre côté bloque le micro pendant sa lecture et une garde', () => {
  const s = new SemiDuplex(0.4);
  s.marquer(1, 0.06);
  assert.equal(s.enLecture(1.2), true);
  assert.equal(s.enLecture(1.5), false);
  s.vider();
  assert.equal(s.enLecture(1.2), false);
});

test('prise de parole : refusée si la liaison ou l’urgence l’interdit ; relâchée revient au repos', () => {
  let autorise = false;
  const evts = [];
  const p = new PriseDeParole({ peutParler: () => autorise, surChangement: (e, r) => evts.push([e, r]) });
  assert.equal(p.appuyer(), false);
  assert.equal(p.etat, 'repos');
  autorise = true;
  assert.equal(p.appuyer(), true);
  assert.equal(p.etat, 'parle');
  p.relacher('relache');
  assert.equal(p.etat, 'repos');
  assert.deepEqual(evts, [['parle', 'appui'], ['repos', 'relache']]);
});

test('prise de parole : couper pendant la parole rend le micro au repos', () => {
  const p = new PriseDeParole({ peutParler: () => true });
  p.appuyer();
  p.couper('liaison perdue');
  assert.equal(p.etat, 'repos');
});

// --- Trames de service : ordres de son et de voie audio ----------------------------------------------------------

test('trames de son : jouer (avec ou sans « en plus »), arrêter, volume ; identifiant borné à 24 octets', () => {
  assert.equal(T_SON, 0xf5);
  assert.deepEqual(decoderSon(encoderSonJouer('sirene')), { action: 'jouer', id: 'sirene', enPlus: false });
  assert.deepEqual(decoderSon(encoderSonJouer('banane', true)), { action: 'jouer', id: 'banane', enPlus: true });
  assert.deepEqual(decoderSon(encoderSonArreter()), { action: 'arreter' });
  const v = decoderSon(encoderSonVolume(0.5));
  assert.equal(v.action, 'volume');
  assert.ok(Math.abs(v.gain - 0.5) < 0.01);
  const long = decoderSon(encoderSonJouer('a'.repeat(40)));
  assert.equal(long.id.length, 24);
});

test('trames de son : un identifiant mal formé (chemin, espaces) est refusé', () => {
  assert.equal(decoderSon(Uint8Array.of(T_SON, 1, 0, ...new TextEncoder().encode('../secret'))), null);
  assert.equal(decoderSon(Uint8Array.of(T_SON, 1, 0, ...new TextEncoder().encode('a b'))), null);
  assert.equal(decoderSon(Uint8Array.of(T_SON, 9)), null);
  assert.equal(decoderSon(Uint8Array.of(0x81, 0)), null);
});

test('voie audio : ouvrir (relais), fermer, écouter on/off', () => {
  assert.equal(T_AUDIO, 0xf6);
  assert.deepEqual(decoderAudio(encoderAudioOuvrir(2)), { action: 'ouvrir', indice: 2 });
  assert.deepEqual(decoderAudio(encoderAudioFermer()), { action: 'fermer' });
  assert.deepEqual(decoderAudio(encoderAudioEcoute(true)), { action: 'ecoute', on: true });
  assert.deepEqual(decoderAudio(encoderAudioEcoute(false)), { action: 'ecoute', on: false });
});

test('état du téléphone : bits haut-parleur, micro en envoi, Opus', () => {
  assert.equal(T_AUDIO_ETAT, 0xf7);
  const e = decoderAudioEtat(encoderAudioEtat(true, false, true));
  assert.deepEqual(e, { hautParleur: true, micro: false, opus: true, pcm: false, voie: false });
  assert.equal(AUDIO_BIT.MICRO, 2);
  assert.deepEqual(decoderAudioEtat(encoderAudioEtat(false, true, false)), { hautParleur: false, micro: true, opus: false, pcm: false, voie: false });
});

test('les nouvelles trames ne sont jamais autorisées vers le rover', () => {
  assert.equal(autoriserVersRover(encoderSonJouer('sirene')), false);
  assert.equal(autoriserVersRover(encoderAudioOuvrir(0)), false);
  assert.equal(autoriserVersRover(Uint8Array.of(T_AUDIO_ETAT, 0)), false);
  assert.equal(autoriserVersRover(Uint8Array.of(T.STOP)), true); // le reste ne change pas
});

test('voie audio : le PC émet « audio » et écoute « audio-tel », le téléphone fait l’inverse', () => {
  const h = 'abc123';
  assert.deepEqual(sujetsAudio(h, 'poste'), { emission: `roveros/v2/${h}/audio`, reception: `roveros/v2/${h}/audio-tel` });
  assert.deepEqual(sujetsAudio(h, 'telephone'), { emission: `roveros/v2/${h}/audio-tel`, reception: `roveros/v2/${h}/audio` });
});

// --- Contrôleur côté PC : la coupure sur liaison perdue --------------------------------------------------------

function faux_transport() {
  const etapes = [];
  const t = new EventTarget();
  t.demanderAudio = (on) => etapes.push(['audio', on]);
  t.ecouter = (on) => etapes.push(['ecoute', on]);
  t.envoyerVoix = () => { etapes.push(['voix']); return true; };
  t.etapes = etapes;
  return t;
}

test('contrôleur PC : parler refusé quand la liaison ne le permet pas (aucune trame, aucun micro)', async () => {
  const t = faux_transport();
  const c = new ControleurMicroPc({ transport: t, peutParler: () => false });
  assert.equal(await c.appuyerParler(), false);
  assert.equal(c.prise.etat, 'repos');
  assert.deepEqual(t.etapes, []);
});

test('contrôleur PC : une liaison perdue coupe la voix et l’écoute, et ferme la voie audio', async () => {
  const t = faux_transport();
  const c = new ControleurMicroPc({ transport: t, peutParler: () => true });
  await c.ecouter(true);
  assert.equal(c.ecouteVoulue, true);
  c.coupeTout('liaison perdue');
  assert.equal(c.ecouteVoulue, false);
  assert.equal(c.prise.etat, 'repos');
  assert.deepEqual(t.etapes.at(-1), ['ecoute', false]);
  assert.ok(t.etapes.some((e) => e[0] === 'audio' && e[1] === false));
});

test('contrôleur PC : relâcher « Parler » garde la voie audio ouverte (tout actif par défaut)', () => {
  const t = faux_transport();
  const c = new ControleurMicroPc({ transport: t, peutParler: () => true });
  c.relacher();
  assert.deepEqual(t.etapes, []);
});

// --- Côté téléphone (relais.js) : coupures et interrupteurs ----------------------------------------------------

test('téléphone : l’arrêt d’urgence du PC coupe le son et le micro, sans toucher au haut-parleur (actif par défaut)', async () => {
  const { Relais } = await import('../js/relais.js');
  const r = new Relais(() => null);
  assert.equal(r.haut, true);
  r.micOn = true;
  r._depuisPoste(Uint8Array.of(T.URGENCE, 1));
  assert.equal(r.haut, true);
  assert.equal(r.micOn, false);
});

test('téléphone : un son est ignoré quand le haut-parleur est coupé, et ne plante pas sans sortie audio', async () => {
  const { Relais } = await import('../js/relais.js');
  const r = new Relais(() => null);
  const messages = [];
  r.addEventListener('etat', (ev) => messages.push(ev.detail.message));
  r.haut = false; // le téléphone a coupé son haut-parleur lui-même
  r._commandeSon(encoderSonJouer('sirene'));
  assert.ok(messages.some((m) => /Son ignoré/.test(m)));
  assert.equal(r.sons.idEnCours, null);
});
