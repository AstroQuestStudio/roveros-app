// micro-pc.js — la voix dans les deux sens, entre le poste de contrôle (PC) et le téléphone posé sur le rover, en direct.
//   - PC -> téléphone : le micro du PC (bouton « Parler », appui maintenu) est joué par le haut-parleur du téléphone ;
//   - téléphone -> PC : le micro du téléphone (interrupteur local, jamais à distance) est écouté sur le PC (« Écouter le rover »).
// Une seule voie MQTT (topics audio / audio-tel, relais-liaison.js) porte les deux sens, sans séquence du relais : chaque paquet
// porte son propre numéro (16 bits). Codec : Opus 48 kHz si les deux appareils le savent, sinon PCM 16 bits 16 kHz (non compressé).
// µ-law 8 bits 16 kHz ne sert plus qu'à décoder un ancien client.
//
// La première partie du fichier est PURE (pas de window, navigator ni AudioContext à l'import) : format des paquets, numéros
// de séquence, codecs, filtres, tampon anti-gigue adaptatif, dissimulation, fondus, anti-larsen, machine de prise de parole,
// résumé de qualité. La seconde partie (adaptateurs navigateur) n'est utilisée qu'à l'exécution ; rien n'est enregistré ni stocké.

// ============================================================================
// 1. Paquets et numéros de séquence
// ============================================================================

/** Codecs d'un paquet (4 bits de poids faible de l'octet d'en-tête). FIN : fin de parole, charge vide (le téléphone fond la voix). */
export const CODEC = { ULAW16: 0, OPUS48: 1, PCM16: 2, FIN: 3 };
export const NOM_CODEC = {
  [CODEC.ULAW16]: 'µ-law 16 kHz 8 bits',
  [CODEC.OPUS48]: 'Opus 48 kHz',
  [CODEC.PCM16]: 'PCM 16 bits 16 kHz',
};
/**
 * En-tête d'un paquet : [codec | durée, seq (2 octets, big-endian)] puis la charge. Les 4 bits de poids fort de l'octet de codec
 * donnent la durée du paquet en dizaines de ms (0 = 60 ms, valeur des anciens paquets).
 */
export const ENTETE_AUDIO = 3;
export const SEQ_MOD = 65536;
export const TRAME_MS = 60; // durée par défaut d'un paquet (relais VPS3 et HiveMQ : ≈ 17 messages/s)
export const TRAME_MS_LIMITE = 100; // relais au débit de messages plus serré : paquets de 100 ms (10 messages/s)
export const TRAME_OPUS_MS = 20; // une trame Opus ; un paquet regroupe TRAME_MS / 20 trames
export const FREQ_ULAW = 16000;
export const FREQ_PCM = 16000;
export const FREQ_OPUS = 48000;
export const FREQ_PASSE_HAUT = 80; // filtre passe-haut du micro avant l'encodeur (grondement, souffle)
export const FREQ_ANTI_REPLI = 7000; // filtre passe-bas avant le passage à 16 kHz (évite le repliement des aigus)
export const FONDU_S = 0.005; // fondu d'entrée et de sortie de la parole : 5 ms (pas de clic)
export const TAMPON_MIN_S = 0.08;
export const TAMPON_MAX_S = 0.2;
const PAS_HAUSSE_S = 0.02;
const PAS_BAISSE_S = 0.01;
/** Dissimulation de perte : gain de la trame de remplacement, 1re, 2e, 3e trame manquante ; silence au-delà. */
export const GAINS_DISSIMULATION = [0.7, 0.4, 0.15];
const TROUS_MAX = 10;

export function encoderPaquetAudio(codec, seq, charge, trameMs = TRAME_MS) {
  const p = new Uint8Array(ENTETE_AUDIO + charge.length);
  const duree = trameMs && trameMs !== TRAME_MS ? Math.round(trameMs / 10) & 0x0f : 0;
  p[0] = ((duree << 4) | (codec & 0x0f)) & 0xff;
  p[1] = (seq >> 8) & 0xff;
  p[2] = seq & 0xff;
  p.set(charge, ENTETE_AUDIO);
  return p;
}

/**
 * Lit un paquet ; null si trop court ou codec inconnu (un ancien client ou un paquet abîmé est simplement ignoré).
 * Un paquet FIN peut n'avoir aucune charge ; les autres codecs en ont une.
 */
export function decoderPaquetAudio(octets) {
  if (!octets || octets.length < ENTETE_AUDIO) return null;
  const codec = octets[0] & 0x0f;
  const duree = octets[0] >> 4;
  const trameMs = duree ? duree * 10 : TRAME_MS;
  const seq = (octets[1] << 8) | octets[2];
  if (codec === CODEC.FIN) return { codec, seq, charge: octets.subarray(ENTETE_AUDIO), trameMs };
  if (octets.length <= ENTETE_AUDIO) return null;
  if (codec !== CODEC.ULAW16 && codec !== CODEC.OPUS48 && codec !== CODEC.PCM16) return null;
  return { codec, seq, charge: octets.subarray(ENTETE_AUDIO), trameMs };
}

/** Avance d'un numéro de séquence, modulo 65536. */
export const avanceSeq = (s, n = 1) => (s + n) % SEQ_MOD;

/** Écart (modulo 65536) entre le numéro attendu et le numéro reçu : 0 = attendu, n > 0 = n trames manquantes, ≥ 32768 = en retard. */
export function ecartSeq(attendu, recu) { return (((recu - attendu) % SEQ_MOD) + SEQ_MOD) % SEQ_MOD; }

/** Le numéro reçu est-il en retard (déjà passé) par rapport au numéro attendu ? */
export function estEnRetard(attendu, recu) { return ecartSeq(attendu, recu) >= SEQ_MOD / 2; }

/**
 * Charge Opus : plusieurs trames de 20 ms regroupées dans un même paquet.
 * Format : [nombre de trames] puis, pour chacune, [longueur (2 octets BE), octets].
 */
export function encoderTramesOpus(trames) {
  const total = trames.reduce((s, t) => s + 2 + t.length, 1);
  const sortie = new Uint8Array(total);
  sortie[0] = trames.length;
  let pos = 1;
  for (const t of trames) {
    sortie[pos] = (t.length >> 8) & 0xff;
    sortie[pos + 1] = t.length & 0xff;
    sortie.set(t, pos + 2);
    pos += 2 + t.length;
  }
  return sortie;
}

/** Relit une charge Opus ; null si elle est incohérente (longueurs qui dépassent la charge). */
export function decoderTramesOpus(charge) {
  if (!charge || charge.length < 1) return null;
  const n = charge[0];
  const trames = [];
  let pos = 1;
  for (let i = 0; i < n; i++) {
    if (pos + 2 > charge.length) return null;
    const len = (charge[pos] << 8) | charge[pos + 1];
    if (pos + 2 + len > charge.length) return null;
    trames.push(charge.subarray(pos + 2, pos + 2 + len));
    pos += 2 + len;
  }
  return trames;
}

/** Choix du codec : Opus si les deux appareils le décodent, sinon PCM 16 bits 16 kHz (µ-law seulement si le PCM n'est pas permis). */
export function choisirCodec({ opus = false, pcm = true } = {}) {
  if (opus) return CODEC.OPUS48;
  return pcm ? CODEC.PCM16 : CODEC.ULAW16;
}

/** Durée des paquets selon le relais : VPS3 (3) et HiveMQ (0) acceptent 60 ms ; les autres, 100 ms (moins de messages/s). */
export function trameMsPourRelais(indice) { return indice === 0 || indice === 3 ? TRAME_MS : TRAME_MS_LIMITE; }

/** Configuration Opus voix : VoIP, parole, FEC, 48 kbit/s. `application` et `signal` ne sont pas dans la spec WebCodecs : ignorées. */
export const CONFIG_OPUS_VOIX = {
  codec: 'opus', sampleRate: FREQ_OPUS, numberOfChannels: 1, bitrate: 48000,
  opus: { application: 'voip', signal: 'voice', frameDuration: 20000, complexity: 9, useinbandfec: true, packetlossperc: 10 },
};
export const CONFIG_OPUS_BASE = { codec: 'opus', sampleRate: FREQ_OPUS, numberOfChannels: 1, bitrate: 48000 };

// ============================================================================
// 2. µ-law (G.711) pour décoder un ancien client, PCM 16 bits pour le repli
// ============================================================================

const BIAIS = 0x84;
const CRETE = 32635;

/** Un échantillon 16 bits (entier, −32768…32767) -> octet µ-law. */
export function ulawCodeEchantillon(s) {
  let signe = 0;
  let v = Math.max(-32768, Math.min(32767, Math.trunc(s)));
  if (v < 0) { signe = 0x80; v = -v; }
  if (v > CRETE) v = CRETE;
  v += BIAIS;
  const exp = Math.min(7, 31 - Math.clz32(v >> 7)); // 0…7 : segment = floor(log2(v >> 7)), comme la table G.711
  const mant = (v >> (exp + 3)) & 0x0f;
  return ~(signe | (exp << 4) | mant) & 0xff;
}

/** Octet µ-law -> échantillon 16 bits (entier). */
export function ulawDecodeOctet(u) {
  const x = ~u & 0xff;
  const t = (((x & 0x0f) << 3) + BIAIS) << ((x & 0x70) >> 4);
  return x & 0x80 ? BIAIS - t : t - BIAIS;
}

/** Flottants (−1…1) -> µ-law. */
export function encoderUlaw(flottants) {
  const sortie = new Uint8Array(flottants.length);
  for (let i = 0; i < flottants.length; i++) sortie[i] = ulawCodeEchantillon(Math.round(flottants[i] * 32767));
  return sortie;
}

/** µ-law -> flottants (−1…1). */
export function decoderUlaw(octets) {
  const sortie = new Float32Array(octets.length);
  for (let i = 0; i < octets.length; i++) sortie[i] = ulawDecodeOctet(octets[i]) / 32768;
  return sortie;
}

/** Flottants (−1…1) -> PCM 16 bits little-endian, 2 octets par échantillon, sans compression. */
export function encoderPcm16(flottants) {
  const sortie = new Uint8Array(flottants.length * 2);
  for (let i = 0; i < flottants.length; i++) {
    const v = Math.max(-32768, Math.min(32767, Math.round(flottants[i] * 32767)));
    sortie[2 * i] = v & 0xff;
    sortie[2 * i + 1] = (v >> 8) & 0xff;
  }
  return sortie;
}

/** PCM 16 bits little-endian -> flottants (−1…1). */
export function decoderPcm16(octets) {
  const n = Math.floor(octets.length / 2);
  const sortie = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = ((octets[2 * i] | (octets[2 * i + 1] << 8)) << 16) >> 16;
    sortie[i] = v / 32768;
  }
  return sortie;
}

// ============================================================================
// 3. Traitement du signal : filtres, rééchantillonnage, gain, limiteur, niveau
// ============================================================================

/**
 * Filtre biquad (Robert Bristow-Johnson) : 'highpass' ou 'lowpass'. État gardé d'un bloc à l'autre, pour un flux continu.
 */
export class FiltreBiquad {
  constructor(type, fc, fs, q = Math.SQRT1_2) {
    const w = (2 * Math.PI * fc) / fs;
    const c = Math.cos(w);
    const al = Math.sin(w) / (2 * q);
    let b0; let b1; let b2;
    if (type === 'lowpass') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
    else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
    const a0 = 1 + al;
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
    this.a1 = (-2 * c) / a0; this.a2 = (1 - al) / a0;
    this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;
  }

  traiter(entree) {
    const sortie = new Float32Array(entree.length);
    for (let i = 0; i < entree.length; i++) {
      const x = entree[i];
      const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
      this.x2 = this.x1; this.x1 = x;
      this.y2 = this.y1; this.y1 = y;
      sortie[i] = y;
    }
    return sortie;
  }
}

/** Rééchantillonnage linéaire (48 kHz -> 16 kHz pour le repli PCM). Le filtre anti-repliement se met avant. */
export function reechantillonner(entree, fIn, fOut) {
  if (fIn === fOut) return Float32Array.from(entree);
  const n = Math.floor((entree.length * fOut) / fIn);
  const sortie = new Float32Array(n);
  const pas = fIn / fOut;
  for (let i = 0; i < n; i++) {
    const x = i * pas;
    const j = Math.floor(x);
    const f = x - j;
    const a = entree[j] ?? 0;
    const b = entree[j + 1] ?? a;
    sortie[i] = a + (b - a) * f;
  }
  return sortie;
}

/** Gain linéaire (0…1 pour baisser ; le volume du téléphone est un plafond). Renvoie un nouveau tableau. */
export function appliquerGain(samples, gain) {
  const g = Math.max(0, Math.min(1, Number(gain) || 0));
  const sortie = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) sortie[i] = samples[i] * g;
  return sortie;
}

/**
 * Limiteur par tanh : tout le signal est déformé un peu (ancienne version, gardée pour le son du PC).
 */
export function limiteur(samples, plafond = 0.8) {
  const p = Math.max(0.05, Math.min(1, plafond));
  const sortie = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) sortie[i] = p * Math.tanh(samples[i] / p);
  return sortie;
}

/**
 * Limiteur qui ne distord pas : strictement linéaire sous le seuil (0,7), puis une courbe continue (dérivée 1 au seuil)
 * qui s'approche de 1 sans jamais le dépasser. Une voix normale ne passe donc jamais par la courbe.
 */
export function limiteurDoux(samples, seuil = 0.7) {
  const s = Math.max(0.1, Math.min(0.99, seuil));
  const reste = 1 - s;
  const sortie = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const a = Math.abs(x);
    if (a <= s) { sortie[i] = x; continue; }
    const y = s + reste * Math.tanh((a - s) / reste);
    sortie[i] = x < 0 ? -y : y;
  }
  return sortie;
}

/** Niveau RMS d'un bloc (0…1). */
export function niveauRms(samples) {
  if (!samples || samples.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i];
  return Math.sqrt(s / samples.length);
}

/** Niveau affiché (0…1) : échelle de −60 dB à 0 dB. */
export function niveauAffiche(rms) {
  if (!(rms > 1e-6)) return 0;
  return Math.max(0, Math.min(1, (20 * Math.log10(rms) + 60) / 60));
}

/** Découpe un flux de blocs en trames de taille fixe (les restes attendent le bloc suivant). */
export class Decoupeur {
  constructor(taille) { this.taille = taille; this.reste = new Float32Array(0); }

  pousser(bloc) {
    const tout = new Float32Array(this.reste.length + bloc.length);
    tout.set(this.reste, 0);
    tout.set(bloc, this.reste.length);
    const trames = [];
    let pos = 0;
    while (tout.length - pos >= this.taille) { trames.push(tout.slice(pos, pos + this.taille)); pos += this.taille; }
    this.reste = tout.slice(pos);
    return trames;
  }
}

/**
 * Dissimulation de perte : remplace `nTrames` trames manquantes par la fin du dernier morceau reçu, atténuée (0,7 puis 0,4,
 * 0,15, puis silence). Vaut mieux qu'un silence sec, qui fait un claquement.
 */
export function dissimuler(dernier, nTrames, echParTrame) {
  const sortie = new Float32Array(Math.max(0, nTrames) * echParTrame);
  const L = dernier?.length ?? 0;
  if (!L) return sortie;
  for (let k = 0; k < nTrames; k++) {
    const g = k < GAINS_DISSIMULATION.length ? GAINS_DISSIMULATION[k] : 0;
    if (g === 0) break;
    for (let i = 0; i < echParTrame; i++) sortie[k * echParTrame + i] = dernier[L - 1 - ((echParTrame - 1 - i) % L)] * g;
  }
  return sortie;
}

/** Points d'automatisation d'un gain pour un fondu d'entrée (0 -> 1 sur FONDU_S) à partir de `debutS`. */
export function pointsFonduEntree(debutS, dureeS = FONDU_S) {
  return [{ t: debutS, v: 0 }, { t: debutS + dureeS, v: 1 }];
}

/** Points d'automatisation d'un gain pour un fondu de sortie (1 -> 0 sur FONDU_S) qui se termine à `finS`. */
export function pointsFonduSortie(finS, dureeS = FONDU_S) {
  return [{ t: finS - dureeS, v: 1 }, { t: finS, v: 0 }];
}

// ============================================================================
// 4. Tampon anti-gigue adaptatif (côté réception)
// ============================================================================

/**
 * Planifie les paquets reçus sur une ligne de temps (secondes, horloge de l'AudioContext). Règles :
 *   - tampon de 80 ms au départ ; il monte de 20 ms (jusqu'à 200 ms) à chaque paquet en retard ou silence par manque de données,
 *     et redescend de 10 ms après 3 s sans incident ;
 *   - un trou de numéros = silence (la ligne de temps reste juste) et `pertes` indique combien de trames manquent ;
 *   - un paquet en retard (déjà passé) est jeté ; un saut trop grand (plus de 20 trames) recale tout ;
 *   - si le retard accumulé dépasse le plafond (tampon maximal + 50 ms), on JETTE ce retard : on recale au tampon, plutôt que de grossir.
 * `arriver(seq, t, dureeS)` renvoie { action: 'jouer', quand, recaler, pertes } ou { action: 'jeter', raison }. `recaler` = true :
 * l'appelant doit couper ce qui est déjà programmé. `pertes` = trames manquantes juste avant ce paquet (0 si recalé).
 */
export class TamponGigue {
  constructor({
    tamponS = TAMPON_MIN_S, tamponMinS = TAMPON_MIN_S, tamponMaxS = TAMPON_MAX_S, plafondS = TAMPON_MAX_S + 0.05,
    dureeTrameS = TRAME_MS / 1000, ecartMax = 20, adaptatif = true, calmeS = 3,
  } = {}) {
    this.tamponS = tamponS;
    this.tamponMinS = tamponMinS;
    this.tamponMaxS = tamponMaxS;
    this.plafondS = plafondS;
    this.dureeTrameS = dureeTrameS;
    this.ecartMax = ecartMax;
    this.adaptatif = adaptatif;
    this.calmeS = calmeS;
    this._calme = null; // instant depuis lequel la liaison est sans incident
    this.attendu = null;
    this.prochain = null;
    this.stats = { recues: 0, pertes: 0, retards: 0, recalages: 0, rattrapages: 0, sousTirages: 0 };
  }

  _plus(t) {
    if (!this.adaptatif) return;
    this.tamponS = Math.min(this.tamponMaxS, this.tamponS + PAS_HAUSSE_S);
    this._calme = t;
  }

  _moins(t) {
    if (!this.adaptatif) return;
    if (this._calme === null) { this._calme = t; return; }
    if (t - this._calme >= this.calmeS && this.tamponS > this.tamponMinS) {
      this.tamponS = Math.max(this.tamponMinS, this.tamponS - PAS_BAISSE_S);
      this._calme = t;
    }
  }

  _demarrer(seq, t, dureeS) {
    const quand = t + this.tamponS;
    this.attendu = avanceSeq(seq);
    this.prochain = quand + dureeS;
    this.dureeTrameS = dureeS;
    return { action: 'jouer', quand, recaler: true, pertes: 0 };
  }

  arriver(seq, t, dureeS = this.dureeTrameS) {
    this.stats.recues++;
    if (this.attendu === null || this.prochain === null) return this._demarrer(seq, t, dureeS);
    const ecart = ecartSeq(this.attendu, seq);
    if (ecart >= SEQ_MOD / 2) { this.stats.retards++; this._plus(t); return { action: 'jeter', raison: 'retard' }; }
    if (ecart > this.ecartMax) { this.stats.recalages++; return this._demarrer(seq, t, dureeS); }
    this.stats.pertes += ecart;
    this.prochain += ecart * this.dureeTrameS; // silence pour les trames manquantes
    let recaler = false;
    if (this.prochain < t) { // la file s'est vidée : on rebâtit le tampon, plus haut
      this.stats.sousTirages++;
      this._plus(t);
      this.prochain = t + this.tamponS;
      recaler = true;
    } else if (this.prochain - t > this.plafondS) { // retard accumulé : on le jette
      this.stats.rattrapages++;
      this._plus(t);
      this.prochain = t + this.tamponS;
      recaler = true;
    } else {
      this._moins(t);
    }
    const quand = this.prochain;
    this.prochain += dureeS;
    this.dureeTrameS = dureeS;
    this.attendu = avanceSeq(seq);
    return { action: 'jouer', quand, recaler, pertes: recaler ? 0 : ecart };
  }

  /** Remise à zéro (fin de voie, fin de parole, nouvelle session). */
  vider() { this.attendu = null; this.prochain = null; }

  statistiques() {
    return { ...this.stats, tamponMs: Math.round(this.tamponS * 1000) };
  }
}

// ============================================================================
// 5. Anti-larsen (semi-duplex) et prise de parole
// ============================================================================

/**
 * Le micro qui écoute ne doit pas renvoyer ce qu'on lui joue : tant que la voix de l'autre côté est en lecture (plus une garde),
 * on n'envoie pas le micro local. `marquer(t, dureeS)` à chaque lecture ; `enLecture(t)` avant chaque envoi.
 */
export class SemiDuplex {
  constructor(gardeS = 0.4) { this.gardeS = gardeS; this.fin = -Infinity; }
  marquer(t, dureeS) { this.fin = Math.max(this.fin, t + dureeS + this.gardeS); }
  enLecture(t) { return t < this.fin; }
  vider() { this.fin = -Infinity; }
}

/**
 * Appui sur « Parler » (PC) : repos -> parle -> repos. Refusé si `peutParler()` est faux (liaison coupée, arrêt d'urgence).
 * `surChangement(etat, raison)` est appelé à chaque changement.
 */
export class PriseDeParole {
  constructor({ peutParler = () => true, surChangement = () => {} } = {}) {
    this.peutParler = peutParler;
    this.surChangement = surChangement;
    this.etat = 'repos';
  }

  appuyer() {
    if (this.etat === 'parle') return true;
    if (!this.peutParler()) return false;
    this.etat = 'parle';
    this.surChangement('parle', 'appui');
    return true;
  }

  relacher(raison = 'relache') {
    if (this.etat !== 'parle') return;
    this.etat = 'repos';
    this.surChangement('repos', raison);
  }

  couper(raison) { this.relacher(raison); }
}

// ============================================================================
// 6. Mesure de qualité : débit, pertes, résumé lisible (pur)
// ============================================================================

export const NOM_RELAIS = ['HiveMQ', 'EMQX', 'Mosquitto', 'VPS3 (serveur AstroQuest)'];

/** Pourcentage de paquets perdus (pertes / (reçus + pertes)), arrondi. */
export function pourcentPertes(pertes, recus) {
  const total = (pertes || 0) + (recus || 0);
  return total ? Math.round((100 * (pertes || 0)) / total) : 0;
}

/** Débit en kbit/s entre deux compteurs d'octets, sur `dureeS` secondes. */
export function debitKbps(octetsAvant, octetsApres, dureeS) {
  return dureeS > 0 ? Math.round((Math.max(0, octetsApres - octetsAvant) * 8) / dureeS / 1000) : 0;
}

/**
 * Lignes lisibles pour le panneau du PC. `emis` : ce que le PC envoie ({ codec, trameMs, kbps, relais }) ; `recu` : ce que le PC
 * reçoit du téléphone ({ codec, recus, pertes, retards, tamponMs }) ; `tel` : ce que le téléphone rapporte de sa propre réception.
 */
export function resumeQualite({ emis, recu, tel, voir } = {}) {
  const lignes = [];
  if (emis) {
    lignes.push(`Émis : ${NOM_CODEC[emis.codec] ?? '?'}, paquets de ${emis.trameMs} ms (${Math.round(1000 / emis.trameMs)} msg/s), `
      + `${emis.kbps} kbit/s, relais ${NOM_RELAIS[emis.relais] ?? '?'}`);
  }
  if (tel) {
    lignes.push(`Reçu par le téléphone : ${tel.recus} paquets, ${tel.pertes} perdus (${pourcentPertes(tel.pertes, tel.recus)} %), `
      + `${tel.retards} en retard, tampon ${tel.tamponMs} ms, codec ${NOM_CODEC[tel.codec] ?? '—'}`);
  }
  if (recu) {
    lignes.push(`Reçu du téléphone : ${recu.recus} paquets, ${recu.pertes} perdus (${pourcentPertes(recu.pertes, recu.recus)} %), `
      + `${recu.retards} en retard, tampon ${recu.tamponMs} ms, codec ${NOM_CODEC[recu.codec] ?? '—'}`);
  }
  if (voir) { // compteurs « voir 0 » : ajoutés seulement quand ils sont fournis
    const n = (v) => (v === null || v === undefined ? 'n.d.' : String(v));
    const crete = voir.crete === null || voir.crete === undefined ? 'n.d.' : `${Math.round(voir.crete)} dBFS`;
    lignes.push(`Voir : capture ${n(voir.capturees)} éch/s (crête ${crete}) · encodé ${n(voir.encodes)}/s · `
      + `envoyé ${n(voir.envoyes)}/s · téléphone reçoit ${n(voir.telRecus)}/s`);
    if (voir.diagnostic) lignes.push(`Diagnostic : ${voir.diagnostic}`);
  }
  return lignes;
}

/** Libellés des états de piste du micro (EmissionMicro.etatPiste). */
const LIBELLE_PISTE = { muette: 'piste muette', desactivee: 'piste désactivée', arretee: 'piste arrêtée', absente: 'aucune piste de micro' };

/**
 * Diagnostic du « voir 0 » (pur). Désigne le PREMIER maillon en panne, de l'amont vers l'aval : audio du PC, micro, capture,
 * encodage, envoi, puis réception par le téléphone. Une valeur null = non mesurée (ignorée) ; `telRecus` null = relevé du téléphone
 * absent (n.d.). Le téléphone est accusé seulement après `telZeros` relevés consécutifs à 0 (son relevé a une seconde de retard).
 * Renvoie { maillon, texte }.
 */
export function diagnosticVoix({
  parle = false, contexte = null, piste = null, capturees = null, crete = null, encodes = null, envoyes = null,
  bloques = 0, raisonsEnvoi = [], telRecus = null, telZeros = 0, hautParleurCoupe = false,
} = {}) {
  if (!parle) return { maillon: 'repos', texte: 'au repos : maintenez 🎤 pour parler' };
  if (contexte && contexte !== 'running') {
    return { maillon: 'audio', texte: contexte === 'suspended' ? "audio du PC suspendu : cliquez sur 🎤 pour le reprendre" : `audio du PC indisponible (${contexte})` };
  }
  if (piste && piste !== 'live') return { maillon: 'micro', texte: `micro : ${LIBELLE_PISTE[piste] ?? piste}, vérifiez le périphérique choisi` };
  if (capturees === 0) return { maillon: 'capture', texte: 'capture 0 : le micro ne fournit aucun échantillon' };
  if (encodes === 0 && bloques > 0) {
    const cause = raisonsEnvoi.length ? raisonsEnvoi.join(', ') : 'envoi non permis';
    return { maillon: 'envoi', texte: `envoi 0 : paquets non émis (${cause})` };
  }
  if (encodes === 0) return { maillon: 'encodage', texte: "encodage 0 : l'audio arrive mais rien n'est encodé" };
  if (envoyes === 0) {
    const cause = raisonsEnvoi.length ? raisonsEnvoi.join(', ') : "file d'envoi saturée ou aucun relais ouvert";
    return { maillon: 'envoi', texte: `envoi 0 : rien ne part vers le relais (${cause})` };
  }
  if (telRecus === null) return { maillon: 'inconnu', texte: 'le PC envoie ; réception par le téléphone : n.d. (pas de relevé)' };
  if (telRecus === 0) {
    if (telZeros < 2) return { maillon: 'telephone?', texte: 'réception par le téléphone : à confirmer (relevé en retard d’une seconde)' };
    const cause = hautParleurCoupe ? ' : haut-parleur du rover coupé sur le téléphone' : '';
    return { maillon: 'telephone', texte: `téléphone ne reçoit pas${cause}` };
  }
  return { maillon: 'ok', texte: 'tout circule : capture, encodage, envoi et réception' };
}

// ============================================================================
// 6 bis. Décisions pures : bouton 🎤, erreurs du micro, saisie au clavier, réglages mémorisés
// ============================================================================

/**
 * État du bouton « Parler » et sa raison (au survol et dans le toast). 'parle' = rouge, 'pret' = vert,
 * 'impossible' = grisé. Ordre des causes : liaison, urgence, micro du PC, téléphone (voie puis annonce), enfin prêt.
 */
export function etatBoutonParler({ liaison = false, urgence = false, telPret = false, voieOuverte = false, micro = 'inconnu', micErreur = '', parle = false, codec = null, audio = 'running' } = {}) {
  if (parle) return { etat: 'parle', raison: 'en train de parler : relâchez pour arrêter' };
  if (!liaison) return { etat: 'impossible', raison: 'pas de liaison avec le téléphone relais' };
  if (urgence) return { etat: 'impossible', raison: "arrêt d'urgence actif" };
  if (micErreur) return { etat: 'impossible', raison: micErreur };
  if (micro === 'refuse') return { etat: 'impossible', raison: 'micro du PC refusé : autorisez-le dans le navigateur' };
  if (micro === 'absent') return { etat: 'impossible', raison: 'aucun micro détecté sur ce PC' };
  if (!voieOuverte) return { etat: 'impossible', raison: 'voie audio en cours d’ouverture' };
  if (!telPret) return { etat: 'impossible', raison: 'le téléphone n’a pas encore ouvert sa voie audio' };
  if (micro === 'inconnu') return { etat: 'pret', raison: 'cliquez une fois pour autoriser le micro du PC' };
  if (audio === 'suspended') return { etat: 'pret', raison: "cliquez sur 🎤 pour activer l'audio du PC" };
  const info = codec === CODEC.ULAW16 ? 'µ-law 8 bits (ancien téléphone)' : (NOM_CODEC[codec] ?? 'codec non négocié');
  return { etat: 'pret', raison: `prêt : ${info}` };
}

/** Message clair pour une erreur du micro (permission, absence de micro, micro occupé…). */
export function messageErreurMicro(e) {
  const nom = e?.name ?? '';
  if (nom === 'NotAllowedError' || nom === 'SecurityError') return 'micro refusé : autorisez le micro pour ce site dans le navigateur';
  if (nom === 'NotFoundError' || nom === 'DevicesNotFoundError' || nom === 'OverconstrainedError') return 'aucun micro détecté sur cet appareil';
  if (nom === 'NotReadableError' || nom === 'TrackStartError') return 'le micro est utilisé par une autre application';
  if (nom === 'AbortError') return 'micro interrompu';
  return `micro indisponible : ${e?.message ?? (nom || 'erreur inconnue')}`;
}

/** Un champ de saisie a-t-il le focus ? Dans ce cas les touches (M, 1 à 9) ne déclenchent rien. */
export function toucheEditable(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file', 'color'].includes(String(el.type ?? 'text').toLowerCase());
  return false;
}

export const CLE_VOLUME_VOIX = 'roveros.voix.volume';
export const VOLUME_VOIX_DEFAUT = 1;
export const GAIN_LECTURE_VOIX = 1.5; // la voix du PC est jouée à ×1,5 avant le limiteur (qui empêche la saturation)
export const CLE_MODE_PAROLE = 'roveros.voix.mode';
export const VOLUME_SONS_DEFAUT = 0.8; // volume de la banque de sons du téléphone (ce qu'il jouait avant la séparation)

/** Gain de lecture de la voix pour un volume voix (0…1) : volume × ×1,5. */
export function gainLectureVoix(volume) {
  return GAIN_LECTURE_VOIX * Math.max(0, Math.min(1, Number(volume) || 0));
}

/** Volume de la voix du PC sur le téléphone (0…1), mémorisé ; 1 par défaut. Tolérant au stockage (try/catch). */
export function lireVolumeVoix(stockage) {
  try {
    const brut = stockage?.getItem(CLE_VOLUME_VOIX);
    if (brut === null || brut === undefined) return VOLUME_VOIX_DEFAUT;
    const v = Number(brut);
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : VOLUME_VOIX_DEFAUT;
  } catch { return VOLUME_VOIX_DEFAUT; }
}

export function ecrireVolumeVoix(stockage, v) {
  try { stockage?.setItem(CLE_VOLUME_VOIX, String(Math.max(0, Math.min(1, Number(v) || 0)))); return true; } catch { return false; }
}

/** Mode du bouton 🎤 : 'maintenu' (appui maintenu, défaut) ou 'bascule' (un clic pour parler, un clic pour arrêter). */
export function lireModeParole(stockage) {
  try { return stockage?.getItem(CLE_MODE_PAROLE) === 'bascule' ? 'bascule' : 'maintenu'; } catch { return 'maintenu'; }
}

export function ecrireModeParole(stockage, mode) {
  try { stockage?.setItem(CLE_MODE_PAROLE, mode === 'bascule' ? 'bascule' : 'maintenu'); return true; } catch { return false; }
}

// ============================================================================
// 6 bis. Sensibilité du micro du PC : gain d'entrée, niveleur, alerte de niveau trop bas (purs)
// ============================================================================

export const SENSIBILITE_DEFAUT = 3;
export const SENSIBILITE_MIN = 1;
export const SENSIBILITE_MAX = 8;
export const CLE_SENSIBILITE = 'roveros.voix.sensibilite';

/** Ramène une sensibilité à 1…8. Vide, absente ou non numérique : défaut (3). */
function bornerSensibilite(v) {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return SENSIBILITE_DEFAUT;
  const n = Number(v);
  if (!Number.isFinite(n)) return SENSIBILITE_DEFAUT;
  return Math.max(SENSIBILITE_MIN, Math.min(SENSIBILITE_MAX, n));
}

/** Sensibilité mémorisée, bornée. Tolérant au stockage (try/catch) : rien de stocké ou erreur → défaut. */
export function lireSensibilite(stockage) {
  try { return bornerSensibilite(stockage?.getItem(CLE_SENSIBILITE)); } catch { return SENSIBILITE_DEFAUT; }
}

/** Mémorise la sensibilité bornée et renvoie la valeur effective (même si le stockage refuse). */
export function ecrireSensibilite(stockage, v) {
  const effective = bornerSensibilite(v);
  try { stockage?.setItem(CLE_SENSIBILITE, String(effective)); } catch { /* stockage refusé : la valeur reste celle de la session */ }
  return effective;
}

/** Gain d'entrée linéaire : la sensibilité est le gain (3 = ×3), bornée à 1…8. */
export function gainEntree(sensibilite) { return bornerSensibilite(sensibilite); }

/**
 * Multiplie un bloc par le gain d'entrée (la sensibilité). NE BORNE PAS à ±1 : une crête au-dessus de 1 reste exacte pour le
 * niveleur (un écrêtage ici déformerait la voix avant mesure). Renvoie un nouveau tableau ; l'entrée n'est pas modifiée.
 */
export function appliquerGainEntree(samples, gain) {
  const g = gainEntree(gain);
  const sortie = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) sortie[i] = samples[i] * g;
  return sortie;
}

export const NIVEAU_PLANCHER_DBFS = -120;

/** Niveau en dBFS d'un RMS (0…1) ; plancher −120 dB pour un signal nul ou négatif. */
export function niveauDbfs(rms) {
  const r = Number(rms);
  if (!(r > 0)) return NIVEAU_PLANCHER_DBFS;
  return Math.max(NIVEAU_PLANCHER_DBFS, 20 * Math.log10(r));
}

export const NIVELEUR_CIBLE_DBFS = -18; // niveau visé pour la parole
export const NIVELEUR_FENETRE_S = 0.3; // RMS lissé sur les 300 ms les plus récentes
export const NIVELEUR_GAIN_MAX = 12; // plafond : ×12 (+21,6 dB)
export const NIVELEUR_GAIN_MIN = 1 / 12; // plancher : ÷12 (−21,6 dB), pour qu'une voix très forte ne tombe pas à zéro
export const NIVELEUR_PORTE_DBFS = -55; // sous ce niveau le gain ne monte pas (pas d'amplification du souffle)
export const NIVELEUR_MONTEE_DB_S = 6; // montée lente : au plus +6 dB par seconde
export const NIVELEUR_DESCENTE_DB_S = 20; // descente rapide : jusqu'à −20 dB par seconde

/**
 * Niveleur de voix : amène la parole vers NIVELEUR_CIBLE_DBFS. Le gain suit le RMS lissé (fenêtre de 300 ms) avec une montée
 * limitée et une descente rapide. Sous la porte de bruit, il ne monte pas et redescend vers ×1. Gain courant dans `gain`.
 */
export class NiveleurVoix {
  constructor({ cibleDbfs = NIVELEUR_CIBLE_DBFS } = {}) {
    this.cibleDbfs = cibleDbfs;
    this.gain = 1;
    this._fenetre = []; // blocs récents : { duree, carre } (carre = RMS² du bloc)
  }

  /** RMS lissé sur les blocs de la fenêtre (0…1). Le plus ancien bloc sort dès que la fenêtre dépasse 300 ms. */
  _lisser(rms, dureeS) {
    this._fenetre.push({ duree: dureeS, carre: rms * rms });
    let duree = this._fenetre.reduce((s, b) => s + b.duree, 0);
    while (this._fenetre.length > 1 && duree > NIVELEUR_FENETRE_S) {
      duree -= this._fenetre.shift().duree;
    }
    const somme = this._fenetre.reduce((s, b) => s + b.carre * b.duree, 0);
    return duree > 0 ? Math.sqrt(Math.max(0, somme) / duree) : 0;
  }

  /** Met le gain à jour avec le RMS d'un bloc (0…1) et sa durée (s). Renvoie le gain courant. */
  mettreAJour(rms, dureeS) {
    if (!(dureeS > 0)) return this.gain;
    const niveau = niveauDbfs(this._lisser(Math.max(0, Number(rms) || 0), dureeS));
    let cible;
    if (niveau < NIVELEUR_PORTE_DBFS) {
      cible = Math.min(this.gain, 1); // porte de bruit : le gain peut descendre, jamais monter
    } else {
      cible = Math.max(NIVELEUR_GAIN_MIN, Math.min(NIVELEUR_GAIN_MAX, 10 ** ((this.cibleDbfs - niveau) / 20)));
    }
    const actuelDb = 20 * Math.log10(this.gain);
    const ecartDb = 20 * Math.log10(cible) - actuelDb;
    const pasDb = ecartDb > 0
      ? Math.min(ecartDb, NIVELEUR_MONTEE_DB_S * dureeS)
      : Math.max(ecartDb, -NIVELEUR_DESCENTE_DB_S * dureeS);
    this.gain = 10 ** ((actuelDb + pasDb) / 20);
    return this.gain;
  }

  /**
   * Bloc de Float32 : renvoie un NOUVEAU tableau = bloc × gain courant, borné à −1…1 (le limiteur doux vient après).
   * Nombre (RMS du bloc) : met le gain à jour et le renvoie.
   */
  traiter(bloc, dureeS) {
    if (typeof bloc === 'number') return this.mettreAJour(bloc, dureeS);
    const g = this.mettreAJour(niveauRms(bloc), dureeS);
    const sortie = new Float32Array(bloc.length);
    for (let i = 0; i < bloc.length; i++) sortie[i] = Math.max(-1, Math.min(1, bloc[i] * g));
    return sortie;
  }
}

export const ALERTE_NIVEAU_DBFS = -40;
export const ALERTE_NIVEAU_DUREE_S = 2;

/**
 * Alerte « parole trop basse » : true UNE SEULE FOIS quand le niveau reste sous le seuil pendant la durée, bouton
 * enfoncé. Réarmée dès que le niveau remonte au seuil ou que le bouton est relâché (le compte repart de zéro).
 */
export class AlerteNiveau {
  constructor({ seuilDbfs = ALERTE_NIVEAU_DBFS, dureeS = ALERTE_NIVEAU_DUREE_S } = {}) {
    this.seuilDbfs = seuilDbfs;
    this.dureeS = dureeS;
    this._debut = null; // instant (s) où le niveau est passé sous le seuil
    this._armee = true;
  }

  /** `dbfs` niveau courant, `t` instant en secondes, `presse` bouton enfoncé. Renvoie true au seul déclenchement. */
  pousser(dbfs, t, presse) {
    if (!presse || !(dbfs < this.seuilDbfs)) { this._debut = null; this._armee = true; return false; }
    if (this._debut === null) this._debut = t;
    if (this._armee && t - this._debut >= this.dureeS - 1e-9) { this._armee = false; return true; }
    return false;
  }
}

// ============================================================================
// 6 ter. Double flux : contre-pression et régulation du débit audio (pur, horloge injectée)
// ============================================================================

/** Débit d'un paquet audio, en octets par seconde (Opus 48 kbit/s = 6 Ko/s). */
export const DEBIT_OCTETS_S = { [CODEC.ULAW16]: 16000, [CODEC.PCM16]: 32000, [CODEC.OPUS48]: 6000 };
export const SEUIL_ACCUMULATION_S = 0.3; // au-delà de 300 ms d'audio en attente dans le socket, les paquets sont jetés
export const SEUIL_COMMANDES_OCTETS = 4096; // socket de commandes engorgé au-delà (retard des ordres du PC)

/** Vrai si l'audio s'accumule dans le socket (plus de seuilS de débit en attente) : on jette, on ne fait pas la queue. */
export function fautJeterAudio(enAttenteOctets, codec, seuilS = SEUIL_ACCUMULATION_S) {
  const debit = DEBIT_OCTETS_S[codec] ?? DEBIT_OCTETS_S[CODEC.ULAW16];
  return (enAttenteOctets || 0) > debit * seuilS;
}

/** Paliers de qualité audio, du meilleur au plus sobre. Le palier suit la liaison ; la vidéo et les commandes passent avant. */
export const PALIERS_AUDIO = [
  { opusKbps: 48, trameMs: TRAME_MS, coupeBruit: true },
  { opusKbps: 24, trameMs: TRAME_MS, coupeBruit: true },
  { opusKbps: 24, trameMs: TRAME_MS_LIMITE, coupeBruit: true },
  { opusKbps: 24, trameMs: TRAME_MS_LIMITE, coupeBruit: false },
];

/**
 * Régulateur : descend d'un palier par seconde tant que la liaison est dégradée (commandes engorgées, vidéo sous 60 % de
 * sa cadence de référence), remonte d'un palier après sainS secondes saines. Horloge injectée (tests).
 */
export class RegulateurAudio {
  constructor({ horloge = () => performance.now(), sainS = 5 } = {}) {
    this.horloge = horloge;
    this.sainS = sainS;
    this.palier = 0;
    this.refIps = 0;
    this.dernierRecul = -Infinity;
    this.sainDepuis = null;
  }

  /** Pousse une mesure (une fois par seconde) ; renvoie le palier courant { palier, ...réglages }. */
  pousser({ videoIps = 0, commandesEngorgees = false } = {}) {
    const t = this.horloge();
    this.refIps = Math.max(this.refIps * 0.98, videoIps); // référence qui retombe lentement
    const videoBaisse = this.refIps > 0 && videoIps < this.refIps * 0.6;
    const degrade = !!commandesEngorgees || videoBaisse;
    const dernier = PALIERS_AUDIO.length - 1;
    if (degrade) {
      this.sainDepuis = null;
      if (t - this.dernierRecul >= 1000 && this.palier < dernier) { this.palier++; this.dernierRecul = t; }
    } else {
      if (this.sainDepuis === null) this.sainDepuis = t;
      if (t - this.sainDepuis >= this.sainS * 1000 && this.palier > 0) { this.palier--; this.sainDepuis = t; }
    }
    return { palier: this.palier, ...PALIERS_AUDIO[this.palier] };
  }
}

// ============================================================================
// 7. Adaptateurs navigateur (rien n'est fait à l'import)
// ============================================================================

/** Contexte audio partagé (voix et sons). Créé ou repris dans un geste de l'utilisateur (autoplay). */
export class SortieAudio {
  constructor() {
    this.ctx = null;
    this.gain = null; // volume des sons (téléphone) et sortie commune du PC
    this.volume = 1;
    this.gainVoix = null; // bus de la voix (téléphone) : gain ×1,5 × volume voix, puis limiteur, vers la destination
    this.limiteurVoix = null;
    this.volumeVoix = VOLUME_VOIX_DEFAUT;
  }

  /** Reprend le contexte (geste de l'utilisateur) et attend l'état « running », au plus `delaiMs`. Renvoie l'état obtenu. */
  async reprendre(delaiMs = 1500) {
    const ctx = this.assurer();
    if (!ctx) return 'absent';
    if (ctx.state === 'running') return 'running';
    let minuterie = null;
    try {
      await Promise.race([
        ctx.resume(),
        new Promise((_, rejet) => { minuterie = setTimeout(() => rejet(new Error('délai')), delaiMs); }),
      ]);
    } catch { /* le navigateur refuse ou tarde : l'état dit où l'on en est */ } finally { clearTimeout(minuterie); }
    return ctx.state;
  }

  /** Bus de la voix (téléphone) : créé à la demande. Le volume voix ne touche pas au volume des sons (gain). */
  busVoix() {
    const ctx = this.assurer();
    if (!ctx) return null;
    if (!this.gainVoix) {
      this.gainVoix = ctx.createGain();
      this.limiteurVoix = ctx.createDynamicsCompressor();
      this.limiteurVoix.threshold.value = -1; // au-delà de −1 dB, le limiteur serre : pas de saturation à ×1,5
      this.limiteurVoix.knee.value = 0;
      this.limiteurVoix.ratio.value = 20;
      this.limiteurVoix.attack.value = 0.003;
      this.limiteurVoix.release.value = 0.1;
      this.gainVoix.connect(this.limiteurVoix);
      this.limiteurVoix.connect(ctx.destination);
      this.gainVoix.gain.value = gainLectureVoix(this.volumeVoix);
    }
    return this.gainVoix;
  }

  /** Volume de la voix (0…1) : seul le bus voix bouge. Prise en compte à la création du bus si elle n'existe pas encore. */
  reglerVolumeVoix(v) {
    this.volumeVoix = Math.max(0, Math.min(1, Number(v) || 0));
    if (this.gainVoix) this.gainVoix.gain.value = gainLectureVoix(this.volumeVoix);
  }

  /** À appeler dans un clic (interrupteur, bouton). Renvoie le contexte, ou null si l'API manque. */
  assurer() {
    if (!this.ctx) {
      const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Ctx) return null;
      this.ctx = new Ctx();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  reglerVolume(v) {
    this.volume = Math.max(0, Math.min(1, Number(v) || 0));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  fermer() {
    try { this.ctx?.close(); } catch { /* déjà fermé */ }
    this.ctx = null; this.gain = null; this.gainVoix = null; this.limiteurVoix = null;
  }
}

/** Opus disponible sur cet appareil (encodeur ET décodeur WebCodecs) ? */
export async function opusDisponible() {
  if (typeof AudioEncoder === 'undefined' || typeof AudioDecoder === 'undefined' || typeof AudioData === 'undefined') return false;
  try {
    const e = await AudioEncoder.isConfigSupported(CONFIG_OPUS_BASE);
    const d = await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: FREQ_OPUS, numberOfChannels: 1 });
    return !!(e.supported && d.supported);
  } catch { return false; }
}

/** Configuration d'encodeur : la configuration voix si le navigateur l'accepte, sinon la configuration de base. */
export async function choisirConfigOpus() {
  try {
    const r = await AudioEncoder.isConfigSupported(CONFIG_OPUS_VOIX);
    if (r.supported) return CONFIG_OPUS_VOIX;
  } catch { /* options refusées : repli */ }
  return CONFIG_OPUS_BASE;
}

/** Contraintes du micro : traitement du signal du navigateur, mono, 48 kHz (souhaités). */
export function contraintesMicro(complet = true, peripherique = '') {
  const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const c = complet ? { ...base, channelCount: { ideal: 1 }, sampleRate: { ideal: FREQ_OPUS } } : base;
  return peripherique ? { ...c, deviceId: { exact: peripherique } } : c;
}

/**
 * Ouvre le micro (contraintes complètes, puis repli si le matériel ne les tient pas). `peripherique` : identifiant choisi sur le PC
 * (vide = micro par défaut). Si ce micro n'est plus là, on retombe sur le micro par défaut. Lève une erreur nommée si refusé.
 */
export async function demanderMicro(peripherique = '') {
  if (!globalThis.navigator?.mediaDevices?.getUserMedia) throw new Error('micro indisponible dans ce navigateur');
  const ouvrir = (c) => navigator.mediaDevices.getUserMedia({ audio: c });
  try {
    return await ouvrir(contraintesMicro(true, peripherique));
  } catch (e) {
    if (e?.name !== 'OverconstrainedError') throw e;
    try {
      return await ouvrir(contraintesMicro(false, peripherique));
    } catch (e2) {
      if (e2?.name !== 'OverconstrainedError' || !peripherique) throw e2;
      return ouvrir(contraintesMicro(false, '')); // le micro choisi a disparu : micro par défaut
    }
  }
}

/** Entrées audio disponibles : [{ id, nom }]. Les noms ne sont connus qu'après l'autorisation du micro ; vide si l'API manque. */
export async function listerMicros() {
  try {
    const liste = await globalThis.navigator?.mediaDevices?.enumerateDevices?.();
    if (!liste) return [];
    return liste.filter((d) => d.kind === 'audioinput').map((d, i) => ({ id: d.deviceId, nom: d.label || `Micro ${i + 1}` }));
  } catch { return []; }
}

/** Compteurs « voir 0 » d'une seconde, à zéro. */
function compteursVides() { return { capturees: 0, crete: 0, encodes: 0, envoyes: 0, bloques: 0 }; }

export const CLE_MICRO = 'roveros.voix.micro';

/** Micro du PC choisi (identifiant), mémorisé ; '' = micro par défaut. Tolérant au stockage. */
export function lireMicro(stockage) {
  try { return String(stockage?.getItem(CLE_MICRO) ?? ''); } catch { return ''; }
}

export function ecrireMicro(stockage, id) {
  try { stockage?.setItem(CLE_MICRO, String(id ?? '')); return true; } catch { return false; }
}

/**
 * Émission d'un micro (PC pour « Parler », téléphone pour son micro). `envoyer(octets)` reçoit chaque paquet ; `estEnvoiPermis()`
 * dit si l'on doit envoyer (semi-duplex, liaison, écoute demandée). `codec` : Opus, PCM16 (défaut sans Opus) ou µ-law ;
 * `trameMs` : durée d'un paquet (60 ou 100 ms selon le relais). Filtre passe-haut 80 Hz avant l'encodeur ; passe-bas 7 kHz
 * avant le passage à 16 kHz. Puis, avant l'encodage : gain d'entrée (sensibilité), niveleur de voix, limiteur doux.
 * À l'arrêt, un paquet FIN signale la fin de parole.
 */
export class EmissionMicro extends EventTarget {
  constructor({ envoyer, estEnvoiPermis = () => true, opus = false, codec = null, trameMs = TRAME_MS, semiDuplex = null, sensibilite = SENSIBILITE_DEFAUT, peripherique = '' }) {
    super();
    this.envoyer = envoyer;
    this.peripherique = peripherique; // micro choisi sur le PC ('' = par défaut)
    this._compteurs = compteursVides(); // compteurs « voir 0 », remis à zéro par lireCompteurs()
    this.estEnvoiPermis = estEnvoiPermis;
    this.codec = codec ?? (opus ? CODEC.OPUS48 : CODEC.PCM16);
    this.trameMs = trameMs;
    this.semiDuplex = semiDuplex;
    this._gainEntree = gainEntree(sensibilite);
    this._niveleur = new NiveleurVoix();
    this.flux = null;
    this.ctx = null;
    this.noeud = null;
    this.encodeur = null;
    this.seq = 0;
    this.enCours = false;
    this._decoupeur = null;
    this._groupe = [];
    this._hp = null;
    this._antiRepli = null;
    this._ts = 0; // horodatage croissant (µs) de l'encodeur Opus
    this.envoyes = 0;
    this.octets = 0;
  }

  /** Ouvre le micro et branche le traitement. */
  async demarrer(sortie) {
    if (this.enCours) return true;
    if (!globalThis.navigator?.mediaDevices?.getUserMedia) throw new Error('micro indisponible dans ce navigateur');
    const flux = await demanderMicro(this.peripherique);
    this.flux = flux;
    const ctx = sortie ? sortie.assurer() : new AudioContext();
    if (!ctx) { this._liberer(); throw new Error('audio indisponible'); }
    this.ctx = ctx;
    const source = ctx.createMediaStreamSource(flux);
    const opus = this.codec === CODEC.OPUS48;
    const fIn = ctx.sampleRate;
    const fOut = opus ? FREQ_OPUS : FREQ_PCM;
    this._hp = new FiltreBiquad('highpass', FREQ_PASSE_HAUT, fIn);
    this._antiRepli = opus ? null : new FiltreBiquad('lowpass', FREQ_ANTI_REPLI, fIn);
    this._decoupeur = new Decoupeur(Math.round((opus ? TRAME_OPUS_MS : this.trameMs) * fIn / 1000));
    if (opus) this._ouvrirEncodeur(await choisirConfigOpus());
    this.noeud = ctx.createScriptProcessor(1024, 1, 1);
    this.noeud.onaudioprocess = (ev) => this._bloc(ev.inputBuffer.getChannelData(0), fIn, fOut);
    const silence = ctx.createGain();
    silence.gain.value = 0;
    source.connect(this.noeud);
    this.noeud.connect(silence);
    silence.connect(ctx.destination);
    this.enCours = true;
    return true;
  }

  _ouvrirEncodeur(config) {
    this.encodeur = new AudioEncoder({
      output: (chunk) => {
        const o = new Uint8Array(chunk.byteLength);
        chunk.copyTo(o);
        this._groupe.push(o);
        if (this._groupe.length === this.trameMs / TRAME_OPUS_MS) {
          const charge = encoderTramesOpus(this._groupe);
          this._groupe = [];
          this._emettre(CODEC.OPUS48, charge);
        }
      },
      error: () => this.arreter(),
    });
    this._configOpus = config;
    this.encodeur.configure(config);
  }

  _bloc(entree, fIn, fOut) {
    const t = this.ctx.currentTime;
    const ecoute = this.estEnvoiPermis() && !this.semiDuplex?.enLecture(t);
    this._compterCapture(entree);
    this.dispatchEvent(new CustomEvent('niveau', { detail: niveauRms(entree) }));
    if (!ecoute) { this._compteurs.bloques++; this._decoupeur.reste = new Float32Array(0); this._groupe = []; return; }
    let copie = this._hp.traiter(entree);
    if (this._antiRepli) copie = this._antiRepli.traiter(copie);
    copie = appliquerGainEntree(copie, this._gainEntree);
    copie = limiteurDoux(this._niveleur.traiter(copie, entree.length / fIn));
    const opus = this.codec === CODEC.OPUS48;
    for (const trame of this._decoupeur.pousser(copie)) {
      const r = reechantillonner(trame, fIn, fOut);
      if (opus) {
        const data = new AudioData({ format: 'f32', sampleRate: FREQ_OPUS, numberOfFrames: r.length, numberOfChannels: 1, timestamp: this._ts, data: r });
        this._ts += 20000;
        this.encodeur.encode(data);
        data.close();
      } else {
        this._emettre(this.codec, this.codec === CODEC.ULAW16 ? encoderUlaw(r) : encoderPcm16(r));
      }
    }
  }

  /** Régule le débit Opus pendant l'émission (le codec reste Opus ; seul le débit change, sans relancer le micro). */
  regler({ opusKbps } = {}) {
    if (!this.encodeur || !this._configOpus || this.codec !== CODEC.OPUS48 || !opusKbps) return;
    const bitrate = Math.round(opusKbps * 1000);
    if (this._configOpus.bitrate === bitrate) return;
    this._configOpus = { ...this._configOpus, bitrate };
    this.encodeur.configure(this._configOpus);
  }

  _emettre(codec, charge) {
    const paquet = encoderPaquetAudio(codec, this.seq, charge, this.trameMs);
    this.seq = avanceSeq(this.seq);
    this.envoyes++;
    this.octets += paquet.length;
    const fin = codec === CODEC.FIN;
    if (!fin) this._compteurs.encodes++;
    const accepte = this.envoyer(paquet);
    if (!fin && accepte !== false) this._compteurs.envoyes++; // accepté par l'envoi (undefined = accepté)
  }

  /** Capture et crête du bloc (avant la garde d'écoute : on sait si le micro entend même quand rien ne part). */
  _compterCapture(entree) {
    let crete = this._compteurs.crete;
    for (let i = 0; i < entree.length; i++) { const a = Math.abs(entree[i]); if (a > crete) crete = a; }
    this._compteurs.crete = crete;
    this._compteurs.capturees += entree.length;
  }

  /** Compteurs de la seconde écoulée (échantillons captés, crête en dBFS, paquets encodés, envoyés, blocs écartés), puis remise à zéro. */
  lireCompteurs() {
    const c = this._compteurs;
    this._compteurs = compteursVides();
    return { capturees: c.capturees, crete: niveauDbfs(c.crete), encodes: c.encodes, envoyes: c.envoyes, bloques: c.bloques };
  }

  /** État de la piste du micro : 'live', 'muette', 'desactivee', 'arretee' ou 'absente'. */
  etatPiste() {
    const p = this.flux?.getAudioTracks?.()[0];
    if (!p) return 'absente';
    if (p.readyState !== 'live') return 'arretee';
    if (p.enabled === false) return 'desactivee';
    if (p.muted) return 'muette';
    return 'live';
  }

  /** Arrêt : un paquet FIN part avant la coupure (le téléphone fond la fin de la parole), puis le micro se coupe. */
  arreter() {
    if (!this.enCours && !this.flux) return;
    if (this.enCours && this.envoyes > 0) this._emettre(CODEC.FIN, new Uint8Array(0));
    this.enCours = false;
    if (this.noeud) this.noeud.onaudioprocess = null;
    try { this.noeud?.disconnect(); } catch { /* déjà coupé */ }
    try { this.encodeur?.close(); } catch { /* déjà fermé */ }
    this.encodeur = null;
    this._liberer();
    this.dispatchEvent(new CustomEvent('niveau', { detail: 0 }));
  }

  statistiques() {
    return { codec: this.codec, trameMs: this.trameMs, paquets: this.envoyes, octets: this.octets };
  }

  _liberer() {
    this.flux?.getTracks().forEach((p) => p.stop()); // on coupe les pistes : le navigateur éteint le micro (pas un simple mute)
    this.flux = null;
  }
}

/**
 * Réception d'une voix : décode (µ-law, PCM ou Opus), programme chaque trame sur la ligne de temps du tampon anti-gigue.
 * Un trou est comblé par la dissimulation ; chaque début de parole a un fondu d'entrée, chaque fin (paquet FIN) un fondu de sortie.
 */
export class LectureVoix extends EventTarget {
  constructor({ sortie, opus = false, dureeTrameS = TRAME_MS / 1000, semiDuplex = null, adaptatif = true, destination = null }) {
    super();
    this.sortie = sortie;
    this.destination = destination; // bus de sortie (la voix du téléphone a le sien) ; à défaut, le volume de sortie
    this.opus = opus;
    this.gigue = new TamponGigue({ dureeTrameS, adaptatif });
    this.semiDuplex = semiDuplex;
    this.sources = [];
    this.decodeur = null;
    this._fileOpus = []; // { quand, entree } : instants de lecture des trames Opus, dans l'ordre de sortie du décodeur
    this._tsDecodage = 0; // horodatage croissant (µs) exigé par le décodeur
    this._dernier = null; // { pcm, freq } : dernier morceau joué, pour la dissimulation
    this._finPrevue = -Infinity; // fin du dernier morceau programmé
    this._dernierGain = null; // gain du dernier morceau programmé (pour le fondu de sortie)
    this.codecRecu = null;
    this.dureeTrameS = dureeTrameS;
  }

  async demarrer() {
    if (this.opus) {
      this.decodeur = new AudioDecoder({
        output: (data) => {
          const n = data.numberOfFrames;
          const pcm = new Float32Array(n);
          data.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
          data.close();
          const cible = this._fileOpus.shift() ?? { quand: this.sortie.ctx.currentTime, entree: false };
          this._planifier(limiteurDoux(pcm), FREQ_OPUS, cible.quand, { entree: cible.entree, memoriser: true });
        },
        error: () => this.arreter(),
      });
      this.decodeur.configure({ codec: 'opus', sampleRate: FREQ_OPUS, numberOfChannels: 1 });
    }
    this.gigue.vider();
  }

  /** Un paquet reçu du relais (octets complets, en-tête compris). */
  recevoir(octets) {
    const p = decoderPaquetAudio(octets);
    const ctx = this.sortie.ctx;
    if (!p || !ctx) return;
    if (p.codec === CODEC.FIN) { this._fin(); return; }
    if (p.codec === CODEC.OPUS48 && !this.decodeur) return; // ce téléphone ne sait pas le décoder : jeté
    const dureeS = p.trameMs / 1000;
    const plan = this.gigue.arriver(p.seq, ctx.currentTime, dureeS);
    if (plan.action !== 'jouer') return;
    if (plan.recaler) this.annuler();
    this.codecRecu = p.codec;
    if (plan.pertes > 0 && this._dernier) {
      const trous = Math.min(plan.pertes, TROUS_MAX);
      this._dissimuler(trous, plan.quand - trous * dureeS, dureeS);
    }
    const entree = plan.recaler;
    if (p.codec === CODEC.ULAW16) {
      this._planifier(limiteurDoux(decoderUlaw(p.charge)), FREQ_ULAW, plan.quand, { entree, memoriser: true });
      return;
    }
    if (p.codec === CODEC.PCM16) {
      this._planifier(limiteurDoux(decoderPcm16(p.charge)), FREQ_PCM, plan.quand, { entree, memoriser: true });
      return;
    }
    const trames = decoderTramesOpus(p.charge);
    if (!trames) return;
    trames.forEach((trame, k) => {
      this._fileOpus.push({ quand: plan.quand + k * 0.02, entree: entree && k === 0 });
      try {
        this.decodeur.decode(new EncodedAudioChunk({ type: 'key', timestamp: this._tsDecodage, data: trame }));
        this._tsDecodage += 20000;
      } catch { this._fileOpus.pop(); }
    });
  }

  /** Fin de parole : fondu de sortie sur le dernier morceau programmé, et la prochaine parole repart d'un tampon neuf. */
  _fin() {
    const ctx = this.sortie.ctx;
    if (ctx && this._dernierGain && this._finPrevue > ctx.currentTime) {
      const [a, b] = pointsFonduSortie(this._finPrevue);
      this._dernierGain.gain.setValueAtTime(a.v, Math.max(a.t, ctx.currentTime));
      this._dernierGain.gain.linearRampToValueAtTime(b.v, b.t);
    }
    this._dernierGain = null;
    this._fileOpus = [];
    this.gigue.vider();
  }

  _dissimuler(trous, debut, dureeS) {
    const { pcm, freq } = this._dernier;
    const echParTrame = Math.round(dureeS * freq);
    this._planifier(dissimuler(pcm, trous, echParTrame), freq, debut, {});
  }

  _planifier(pcm, freq, quand, { entree = false, memoriser = false } = {}) {
    const ctx = this.sortie.ctx;
    if (!ctx) return;
    const echantillons = reechantillonner(pcm, freq, ctx.sampleRate);
    const tampon = ctx.createBuffer(1, echantillons.length, ctx.sampleRate);
    tampon.copyToChannel(echantillons, 0);
    const src = ctx.createBufferSource();
    src.buffer = tampon;
    const gain = ctx.createGain();
    src.connect(gain);
    gain.connect(this.destination ?? this.sortie.gain);
    const debut = Math.max(quand, ctx.currentTime);
    if (entree) {
      const [a, b] = pointsFonduEntree(debut);
      gain.gain.setValueAtTime(a.v, a.t);
      gain.gain.linearRampToValueAtTime(b.v, b.t);
    }
    src.start(debut);
    src.onended = () => { this.sources = this.sources.filter((s) => s !== src); };
    this.sources.push(src);
    this._finPrevue = debut + tampon.duration;
    this._dernierGain = gain;
    if (memoriser) this._dernier = { pcm, freq };
    this.semiDuplex?.marquer(ctx.currentTime, tampon.duration);
    this.dispatchEvent(new CustomEvent('niveau', { detail: niveauRms(pcm) }));
  }

  /** Coupe ce qui est programmé (rattrapage, arrêt d'urgence, liaison perdue). */
  annuler() {
    for (const s of this.sources) { try { s.stop(); } catch { /* déjà arrêté */ } }
    this.sources = [];
    this._fileOpus = [];
    this._finPrevue = -Infinity;
    this._dernierGain = null;
    this.gigue.vider();
  }

  arreter() {
    this.annuler();
    try { this.decodeur?.close(); } catch { /* déjà fermé */ }
    this.decodeur = null;
  }

  /** Mesure de réception (pour le panneau, et renvoyée au PC par le téléphone). */
  statistiques() {
    const s = this.gigue.statistiques();
    return { codec: this.codecRecu, recus: s.recues, pertes: s.pertes, retards: s.retards, tamponMs: s.tamponMs };
  }
}

/** État du téléphone tel qu'il est connu du PC : rien n'est supposé avant qu'il ait répondu. */
const DISTANT_VIDE = () => ({ hautParleur: false, micro: false, opus: false, pcm: false, voie: false });

/**
 * Côté PC : « Parler » (le micro du PC, joué par le téléphone) et « Écouter le rover » (le micro du téléphone, joué ici).
 * Tout est actif par défaut : la voie audio s'ouvre dès que la liaison est établie (ouvrirVoie). « Parler » n'émet que si la voie
 * est ouverte des deux côtés, si le codec est négocié et si le micro du PC est autorisé ; chaque refus dit pourquoi.
 * transport : demanderAudio(on), ecouter(on), envoyerVoix(octets), relaisAudio() ; il émet « voix », « audioetat »,
 * « voixstat » et « voieaudio » ({ ouverte }). Événements émis : « etat », « niveau », « qualite ».
 */
export class ControleurMicroPc extends EventTarget {
  constructor({ transport, peutParler = () => true, etatLiaison = () => ({ liaison: true, urgence: false }), sensibilite = SENSIBILITE_DEFAUT, peripherique = '', horlogeS = () => performance.now() / 1000 }) {
    super();
    this.t = transport;
    this.sortie = new SortieAudio();
    this.peutParler = peutParler;
    this.etatLiaison = etatLiaison;
    this.horlogeS = horlogeS;
    this.peripherique = peripherique; // micro choisi sur le PC ('' = par défaut)
    this.alerteMicro = ''; // « micro muet ou mauvais périphérique » : affiché pendant l'appui seulement
    this._alerte = new AlerteNiveau();
    this._telPrec = null; // dernier relevé de réception du téléphone : { recus, t }
    this._telDebit = null; // paquets reçus par le téléphone par seconde (null = n.d.)
    this._telDebitT = -Infinity; // instant du dernier débit calculé
    this._telZeros = 0; // relevés consécutifs à 0 paquet reçu
    this.sensibilite = gainEntree(sensibilite);
    this.prise = new PriseDeParole({ peutParler: () => this.peutParler(), surChangement: (etat, raison) => this._evt(raison) });
    this.emission = null;
    this.voix = null;
    this.ecouteVoulue = false;
    this.distant = DISTANT_VIDE();
    this.opusLocal = false;
    this.voieOuverte = !!transport.voieAudioOuverte?.(); // notre côté : la session audio du PC est ouverte
    this.micro = 'inconnu'; // 'inconnu' | 'accorde' | 'refuse' | 'absent'
    this.micErreur = '';
    this.statsTel = null; // mesure de réception rapportée par le téléphone (ce qu'il entend de notre voix)
    this._octetsAvant = 0;
    this._opusPret = opusDisponible().then((v) => { this.opusLocal = v; });
    transport.addEventListener('voix', (ev) => { if (this.ecouteVoulue && this.prise.etat !== 'parle') this.voix?.recevoir(ev.detail); });
    transport.addEventListener('audioetat', (ev) => { this.distant = { ...this.distant, ...ev.detail }; this._evt(); });
    transport.addEventListener('voixstat', (ev) => { this.statsTel = ev.detail; this._mesurerTel(ev.detail?.recus); });
    transport.addEventListener('voieaudio', (ev) => { this.voieOuverte = !!ev.detail?.ouverte; this._evt(); });
    this.regulateur = new RegulateurAudio();
    this.palier = this.regulateur.pousser({});
    this._minuterie = setInterval(() => this._publierQualite(), 1000);
    this._minuterie?.unref?.();
  }

  _evt(raison = '') {
    this.dispatchEvent(new CustomEvent('etat', {
      detail: { parle: this.prise.etat === 'parle', ecoute: this.ecouteVoulue, distant: this.distant, raison, parler: this.etatParler(), alerte: this.alerteMicro },
    }));
  }

  relaisAudio() { return this.t.relaisAudio?.() ?? 0; }

  /** Codec négocié avec le téléphone : Opus si les deux le décodent, sinon PCM 16 kHz (µ-law pour un ancien téléphone). */
  codecNegocie() { return choisirCodec({ opus: this.opusLocal && this.distant.opus, pcm: this.distant.pcm }); }

  /** Le téléphone annonce qu'il a ouvert sa voie audio. */
  telPret() { return this.distant.voie === true; }

  /** État du bouton « Parler » et sa raison (icône 🎤, survol, toast). */
  etatParler() {
    const l = this.etatLiaison();
    return etatBoutonParler({
      liaison: !!l.liaison, urgence: !!l.urgence, telPret: this.telPret(), voieOuverte: this.voieOuverte,
      micro: this.micro, micErreur: this.micErreur, parle: this.prise.etat === 'parle', codec: this.codecNegocie(),
      audio: this.sortie.ctx?.state === 'suspended' ? 'suspended' : 'running',
    });
  }

  /** Sensibilité du micro (gain d'entrée) : prise en compte à la prochaine parole. */
  reglerSensibilite(v) { this.sensibilite = gainEntree(v); }

  /** Micro choisi sur le PC (identifiant, '' = par défaut) : pris en compte à la prochaine parole. */
  reglerPeripherique(id) { this.peripherique = String(id ?? ''); }

  /** Débit de réception du téléphone, déduit de son compteur cumulé (u16, modulo 65536) entre deux relevés. */
  _mesurerTel(recus) {
    if (!Number.isFinite(recus)) return;
    const t = this.horlogeS();
    const prec = this._telPrec;
    this._telPrec = { recus, t };
    if (!prec) return;
    const dt = t - prec.t;
    const delta = (recus - prec.recus + 65536) % 65536;
    if (!(dt > 0) || dt > 3 || delta > 32768) { this._telDebit = null; return; } // trou, ou voie redémarrée : n.d.
    this._telDebit = Math.round(delta / dt);
    this._telDebitT = t;
  }

  /** Pourquoi l'envoi ne part pas (voie, poignée de main du téléphone). Vide si rien d'évident. */
  _raisonsEnvoi() {
    const r = [];
    if (!this.voieOuverte) r.push('voie audio fermée');
    if (!this.telPret()) r.push('téléphone sans poignée de main');
    return r;
  }

  /** Alerte « parole trop basse » : crête sous −40 dBFS pendant 2 s, bouton enfoncé. Une fois par appui. */
  _alerter(crete, parle) {
    if (!this._alerte.pousser(crete, this.horlogeS(), parle)) return; // AlerteNiveau : une fois par armement (appui)
    this.alerteMicro = 'micro muet ou mauvais périphérique';
    this.dispatchEvent(new CustomEvent('alerte', { detail: this.alerteMicro }));
  }

  /** Ouvre la voie audio dès que la liaison est là : tout actif par défaut. Elle se ferme avec la liaison (coupeTout). */
  ouvrirVoie() {
    this.t.demanderAudio(true);
    this.sortie.assurer();
  }

  /** Premier clic sur 🎤 : demande l'autorisation du micro. Le micro n'est pas ouvert pour autant. */
  async preparerMicro() {
    if (this.micro === 'accorde') return true;
    try {
      const flux = await demanderMicro(this.peripherique);
      flux.getTracks().forEach((p) => p.stop());
      this.micro = 'accorde';
      this.micErreur = '';
      // « prêt » seulement quand l'audio du PC tourne (le navigateur le suspend tant qu'on ne l'a pas repris dans un geste)
      const audio = await this.sortie.reprendre();
      this._evt(audio === 'running' ? 'micro du PC autorisé : maintenez 🎤 pour parler' : "micro du PC autorisé : cliquez 🎤 à nouveau pour activer l'audio");
      return true;
    } catch (e) {
      this._refuserMicro(e);
      return false;
    }
  }

  _refuserMicro(e) {
    this.micro = e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? 'refuse' : 'absent';
    this.micErreur = messageErreurMicro(e);
    this._evt(this.micErreur);
  }

  /** Appui sur « Parler » : émet seulement si tout est prêt ; sinon la raison est dite (jamais de silence). */
  async appuyerParler() {
    if (this.prise.etat === 'parle') return true;
    this.sortie.assurer(); // dans le geste du clic : l'AudioContext se crée ou se reprend ici, avant toute attente
    if (!this.peutParler()) { this._evt(this.etatParler().raison); return false; }
    if (this.micro !== 'accorde') { await this.preparerMicro(); return false; }
    if (!this.telPret() || !this.voieOuverte) { this._evt(this.etatParler().raison); return false; }
    if (!this.prise.appuyer()) return false;
    this.alerteMicro = '';
    this._alerte = new AlerteNiveau();
    const audio = await this.sortie.reprendre();
    if (this.prise.etat !== 'parle') return false; // relâché pendant la reprise
    if (audio !== 'running') { this.prise.couper("audio du PC suspendu : cliquez à nouveau sur 🎤"); return false; }
    await this._opusPret;
    if (this.prise.etat !== 'parle') return false; // relâché pendant l'attente : le micro ne s'ouvre pas
    const emission = new EmissionMicro({
      envoyer: (p) => this.t.envoyerVoix(p),
      estEnvoiPermis: () => this.prise.etat === 'parle',
      codec: this.codecNegocie(),
      trameMs: trameMsPourRelais(this.relaisAudio()),
      sensibilite: this.sensibilite,
      peripherique: this.peripherique,
    });
    emission.addEventListener('niveau', (ev) => this.dispatchEvent(new CustomEvent('niveau', { detail: { source: 'parole', valeur: niveauAffiche(ev.detail) } })));
    this.emission = emission;
    try {
      await emission.demarrer(this.sortie);
      if (this.prise.etat !== 'parle') { emission.arreter(); this.emission = null; return false; } // relâché pendant l'ouverture
      return true;
    } catch (e) {
      this.emission = null;
      this._refuserMicro(e);
      this.prise.couper(this.micErreur);
      return false;
    }
  }

  /** Relâchement de « Parler » : le micro du PC se coupe aussitôt, après le paquet de fin. La voie reste ouverte. */
  relacher(raison = 'relache') {
    this.emission?.arreter();
    this.emission = null;
    this.alerteMicro = '';
    this.prise.relacher(raison);
  }

  /** « Écouter le rover » : le téléphone ouvre son micro (automatiquement) tant que le PC écoute. */
  async ecouter(on) {
    this.ecouteVoulue = !!on;
    if (on) {
      this.ouvrirVoie();
      await this._opusPret;
      if (!this.voix) {
        this.voix = new LectureVoix({ sortie: this.sortie, opus: this.opusLocal });
        this.voix.addEventListener('niveau', (ev) => this.dispatchEvent(new CustomEvent('niveau', { detail: { source: 'ecoute', valeur: niveauAffiche(ev.detail) } })));
        await this.voix.demarrer();
      }
    } else {
      this.voix?.arreter();
      this.voix = null;
    }
    this.t.ecouter(this.ecouteVoulue);
    this._evt();
  }

  /** Lignes du panneau de qualité, une fois par seconde (débit calculé sur la seconde écoulée). */
  _publierQualite() {
    const e = this.emission?.statistiques();
    const compt = this.emission?.lireCompteurs() ?? null; // compteurs « voir 0 » de la seconde, remis à zéro
    const kbps = this.emission ? debitKbps(this._octetsAvant, this.emission.octets, 1) : 0;
    this._octetsAvant = this.emission ? this.emission.octets : 0;
    const r = this.voix?.statistiques();
    const t = this.horlogeS();
    const telRecus = this._telDebit !== null && t - this._telDebitT <= 3 ? this._telDebit : null; // n.d. si le relevé est vieux
    this._telZeros = telRecus === 0 ? this._telZeros + 1 : 0;
    const parle = this.prise.etat === 'parle';
    if (compt) this._alerter(compt.crete, parle);
    if (!e && !r && !this.statsTel) return;
    // Double flux : la voix descend de palier si la vidéo ou les commandes souffrent, remonte quand la liaison est saine.
    const ips = this.t.lireCadenceVideo?.() ?? 0;
    const engorge = !!this.t.commandesEngorgees?.();
    this.palier = this.regulateur.pousser({ videoIps: ips, commandesEngorgees: engorge });
    this.emission?.regler({ opusKbps: this.palier.opusKbps });
    const diag = diagnosticVoix({
      parle,
      contexte: this.sortie.ctx ? this.sortie.ctx.state : null,
      piste: this.emission ? this.emission.etatPiste() : null,
      capturees: compt?.capturees ?? null,
      encodes: compt?.encodes ?? null,
      envoyes: compt?.envoyes ?? null,
      bloques: compt?.bloques ?? 0,
      raisonsEnvoi: this._raisonsEnvoi(),
      telRecus,
      telZeros: this._telZeros,
      hautParleurCoupe: this.telPret() && this.distant.hautParleur === false,
    });
    const lignes = resumeQualite({
      emis: e && { codec: e.codec, trameMs: e.trameMs, kbps, relais: this.relaisAudio() },
      recu: r,
      tel: this.statsTel,
      voir: compt ? {
        capturees: compt.capturees, crete: compt.crete, encodes: compt.encodes, envoyes: compt.envoyes,
        telRecus, diagnostic: diag.texte,
      } : undefined,
    });
    const marque = this.emission || this.voix ? 'audio actif' : 'audio au repos';
    lignes.push(`Double flux : vidéo ${ips.toFixed(1)} i/s · commandes ${engorge ? 'engorgées' : 'fluides'} · ${marque} · palier ${this.palier.palier + 1}/${PALIERS_AUDIO.length} (${this.palier.opusKbps} kbit/s)`);
    this.dispatchEvent(new CustomEvent('qualite', { detail: lignes }));
  }

  /** Arrêt de ce que dit ou écoute le PC (bouton relâché, onglet caché, arrêt d'urgence) : la voie reste ouverte. */
  arreterSaisie(raison = '') {
    this.emission?.arreter();
    this.emission = null;
    this.alerteMicro = '';
    this.prise.couper(raison);
    this.voix?.arreter();
    this.voix = null;
    const etait = this.ecouteVoulue;
    this.ecouteVoulue = false;
    if (etait) this.t.ecouter(false);
    this._evt(raison);
  }

  /** Coupure complète (liaison perdue, changement de liaison) : envoi, écoute et voie audio se ferment. */
  coupeTout(raison) {
    this.emission?.arreter();
    this.emission = null;
    this.alerteMicro = '';
    this.prise.couper(raison);
    this.voix?.arreter();
    this.voix = null;
    const etait = this.ecouteVoulue;
    this.ecouteVoulue = false;
    this.voieOuverte = false;
    this.distant = DISTANT_VIDE();
    this.t.demanderAudio(false);
    if (etait) this.t.ecouter(false);
    this._evt(raison);
  }
}
