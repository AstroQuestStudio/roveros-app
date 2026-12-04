// micro-pc.js — la voix dans les deux sens, entre le poste de contrôle (PC) et le téléphone posé sur le rover, en direct.
//   - PC -> téléphone : le micro du PC (bouton « Parler », appui maintenu) est joué par le haut-parleur du téléphone ;
//   - téléphone -> PC : le micro du téléphone (interrupteur local, jamais à distance) est écouté sur le PC (« Écouter le rover »).
// Une seule voie MQTT (topics audio / audio-tel, relais-liaison.js) porte les deux sens, sans séquence du relais : chaque paquet
// porte son propre numéro (16 bits). Codec : Opus (WebCodecs) si les deux appareils le savent, sinon µ-law 16 kHz.
//
// La première partie du fichier est PURE (pas de window, navigator ni AudioContext à l'import) : format des paquets, numéros
// de séquence, µ-law, rééchantillonnage, gain, limiteur, niveau, tampon anti-gigue, anti-larsen, machine de prise de parole.
// La seconde partie (adaptateurs navigateur) n'est utilisée qu'à l'exécution ; rien n'est enregistré ni stocké.

// ============================================================================
// 1. Paquets et numéros de séquence
// ============================================================================

export const CODEC = { ULAW16: 0, OPUS48: 1 };
/** En-tête d'un paquet : [codec, seq (2 octets, big-endian)] puis la charge. */
export const ENTETE_AUDIO = 3;
export const SEQ_MOD = 65536;
export const TRAME_MS = 60; // durée d'un paquet : 60 ms (≈ 17 messages/s, sous le plafond des relais)
export const FREQ_ULAW = 16000;
export const FREQ_OPUS = 48000;

export function encoderPaquetAudio(codec, seq, charge) {
  const p = new Uint8Array(ENTETE_AUDIO + charge.length);
  p[0] = codec & 0xff;
  p[1] = (seq >> 8) & 0xff;
  p[2] = seq & 0xff;
  p.set(charge, ENTETE_AUDIO);
  return p;
}

/** Lit un paquet ; null si trop court ou codec inconnu (un ancien client ou un paquet abîmé est simplement ignoré). */
export function decoderPaquetAudio(octets) {
  if (!octets || octets.length <= ENTETE_AUDIO) return null;
  const codec = octets[0];
  if (codec !== CODEC.ULAW16 && codec !== CODEC.OPUS48) return null;
  return { codec, seq: (octets[1] << 8) | octets[2], charge: octets.subarray(ENTETE_AUDIO) };
}

/** Avance d'un numéro de séquence, modulo 65536. */
export const avanceSeq = (s, n = 1) => (s + n) % SEQ_MOD;

/** Écart (modulo 65536) entre le numéro attendu et le numéro reçu : 0 = attendu, n > 0 = n trames manquantes, ≥ 32768 = en retard. */
export function ecartSeq(attendu, recu) { return (((recu - attendu) % SEQ_MOD) + SEQ_MOD) % SEQ_MOD; }

/** Le numéro reçu est-il en retard (déjà passé) par rapport au numéro attendu ? */
export function estEnRetard(attendu, recu) { return ecartSeq(attendu, recu) >= SEQ_MOD / 2; }

/**
 * Charge Opus : plusieurs trames de 20 ms regroupées dans un même paquet de 60 ms.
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

// ============================================================================
// 2. µ-law (G.711) : 16 bits -> 8 bits, pour le repli sans Opus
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

// ============================================================================
// 3. Traitement du signal : rééchantillonnage, gain, limiteur, niveau
// ============================================================================

/** Rééchantillonnage linéaire (48 kHz -> 16 kHz pour le repli µ-law). */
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
 * Limiteur doux : aucun échantillon ne dépasse `plafond` (0,8 par défaut), sans crête dure qui sonne mal. C'est la protection
 * contre la saturation du haut-parleur et contre le larsen.
 */
export function limiteur(samples, plafond = 0.8) {
  const p = Math.max(0.05, Math.min(1, plafond));
  const sortie = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) sortie[i] = p * Math.tanh(samples[i] / p);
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

// ============================================================================
// 4. Tampon anti-gigue (côté réception)
// ============================================================================

/**
 * Planifie les paquets reçus sur une ligne de temps (secondes, horloge de l'AudioContext). Règles :
 *   - tampon de 120 ms (entre 80 et 150) avant la première lecture et après chaque manque ;
 *   - un trou de numéros = silence de la durée des trames manquantes (la ligne de temps reste juste) ;
 *   - un paquet en retard (déjà passé) est jeté ; un saut trop grand (plus de 20 trames) recale tout ;
 *   - si le retard accumulé dépasse le plafond (200 ms), on JETTE ce retard : on recale au tampon, plutôt que de grossir.
 * `arriver(seq, t)` renvoie { action: 'jouer', quand, recaler } ou { action: 'jeter', raison }. `recaler` = true : l'appelant
 * doit couper ce qui est déjà programmé (sinon le retard resterait audible).
 */
export class TamponGigue {
  constructor({ tamponS = 0.12, plafondS = 0.2, dureeTrameS = TRAME_MS / 1000, ecartMax = 20 } = {}) {
    this.tamponS = tamponS;
    this.plafondS = plafondS;
    this.dureeTrameS = dureeTrameS;
    this.ecartMax = ecartMax;
    this.attendu = null;
    this.prochain = null;
    this.stats = { recues: 0, pertes: 0, retards: 0, recalages: 0, rattrapages: 0, sousTirages: 0 };
  }

  _demarrer(seq, t, quand = t + this.tamponS) {
    this.attendu = avanceSeq(seq);
    this.prochain = quand + this.dureeTrameS;
    return { action: 'jouer', quand, recaler: true };
  }

  arriver(seq, t) {
    this.stats.recues++;
    if (this.attendu === null || this.prochain === null) return this._demarrer(seq, t);
    const ecart = ecartSeq(this.attendu, seq);
    if (ecart >= SEQ_MOD / 2) { this.stats.retards++; return { action: 'jeter', raison: 'retard' }; }
    if (ecart > this.ecartMax) { this.stats.recalages++; return this._demarrer(seq, t); }
    this.stats.pertes += ecart;
    this.prochain += ecart * this.dureeTrameS; // silence pour les trames manquantes
    let recaler = false;
    if (this.prochain < t) { // la file s'est vidée : on rebâtit le tampon
      this.stats.sousTirages++;
      this.prochain = t + this.tamponS;
      recaler = true;
    } else if (this.prochain - t > this.plafondS) { // retard accumulé : on le jette
      this.stats.rattrapages++;
      this.prochain = t + this.tamponS;
      recaler = true;
    }
    const quand = this.prochain;
    this.prochain += this.dureeTrameS;
    this.attendu = avanceSeq(seq);
    return { action: 'jouer', quand, recaler };
  }

  /** Remise à zéro (fin de voie, nouvelle session). */
  vider() { this.attendu = null; this.prochain = null; }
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
// 6. Adaptateurs navigateur (rien n'est fait à l'import)
// ============================================================================

/** Contexte audio partagé (voix et sons). Créé ou repris dans un geste de l'utilisateur (autoplay). */
export class SortieAudio {
  constructor() { this.ctx = null; this.gain = null; this.volume = 1; }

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

  fermer() { try { this.ctx?.close(); } catch { /* déjà fermé */ } this.ctx = null; this.gain = null; }
}

/** Opus disponible sur cet appareil (encodeur ET décodeur WebCodecs) ? */
export async function opusDisponible() {
  if (typeof AudioEncoder === 'undefined' || typeof AudioDecoder === 'undefined' || typeof AudioData === 'undefined') return false;
  try {
    const e = await AudioEncoder.isConfigSupported({ codec: 'opus', sampleRate: FREQ_OPUS, numberOfChannels: 1, bitrate: 24000 });
    const d = await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: FREQ_OPUS, numberOfChannels: 1 });
    return !!(e.supported && d.supported);
  } catch { return false; }
}

/**
 * Émission d'un micro (PC pour « Parler », téléphone pour son micro). `envoyer(octets)` reçoit chaque paquet ; `estEnvoiPermis()`
 * dit si l'on doit envoyer (semi-duplex, liaison, écoute demandée). Les trames vont par 60 ms ; Opus regroupe 3 trames de 20 ms.
 */
export class EmissionMicro extends EventTarget {
  constructor({ envoyer, estEnvoiPermis = () => true, opus = false, semiDuplex = null }) {
    super();
    this.envoyer = envoyer;
    this.estEnvoiPermis = estEnvoiPermis;
    this.opus = opus;
    this.semiDuplex = semiDuplex;
    this.flux = null;
    this.ctx = null;
    this.noeud = null;
    this.encodeur = null;
    this.seq = 0;
    this.enCours = false;
    this._decoupeur = null;
    this._groupe = [];
    this._ts = 0; // horodatage croissant (µs) de l'encodeur Opus
    this.envoyes = 0;
  }

  /** Ouvre le micro. Les contraintes de traitement du signal sont celles du navigateur (écho, bruit). */
  async demarrer(sortie) {
    if (this.enCours) return true;
    if (!globalThis.navigator?.mediaDevices?.getUserMedia) throw new Error('micro indisponible dans ce navigateur');
    const flux = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    this.flux = flux;
    const ctx = sortie ? sortie.assurer() : new AudioContext();
    if (!ctx) { this._liberer(); throw new Error('audio indisponible'); }
    this.ctx = ctx;
    const source = ctx.createMediaStreamSource(flux);
    const taille = 2048;
    this.noeud = ctx.createScriptProcessor(taille, 1, 1);
    const silence = ctx.createGain();
    silence.gain.value = 0;
    const fIn = ctx.sampleRate;
    const fOut = this.opus ? FREQ_OPUS : FREQ_ULAW;
    const trameS = Math.round((this.opus ? 20 : TRAME_MS) * fIn / 1000); // Opus : trames de 20 ms ; µ-law : paquets de 60 ms
    this._decoupeur = new Decoupeur(trameS);
    if (this.opus) this._ouvrirEncodeur();
    this.noeud.onaudioprocess = (ev) => this._bloc(ev.inputBuffer.getChannelData(0), fIn, fOut);
    source.connect(this.noeud);
    this.noeud.connect(silence);
    silence.connect(ctx.destination);
    this.enCours = true;
    return true;
  }

  _ouvrirEncodeur() {
    this.encodeur = new AudioEncoder({
      output: (chunk) => {
        const o = new Uint8Array(chunk.byteLength);
        chunk.copyTo(o);
        this._groupe.push(o);
        if (this._groupe.length === 3) {
          const charge = encoderTramesOpus(this._groupe);
          this._groupe = [];
          this._emettre(CODEC.OPUS48, charge);
        }
      },
      error: () => this.arreter(),
    });
    this.encodeur.configure({ codec: 'opus', sampleRate: FREQ_OPUS, numberOfChannels: 1, bitrate: 24000 });
  }

  _bloc(entree, fIn, fOut) {
    const t = this.ctx.currentTime;
    const ecoute = this.estEnvoiPermis() && !this.semiDuplex?.enLecture(t);
    this.dispatchEvent(new CustomEvent('niveau', { detail: niveauRms(entree) }));
    if (!ecoute) { this._decoupeur.reste = new Float32Array(0); this._groupe = []; return; }
    const copie = Float32Array.from(entree);
    for (const trame of this._decoupeur.pousser(copie)) {
      const r = reechantillonner(trame, fIn, fOut);
      if (this.opus) {
        const data = new AudioData({ format: 'f32', sampleRate: FREQ_OPUS, numberOfFrames: r.length, numberOfChannels: 1, timestamp: this._ts, data: r });
        this._ts += 20000;
        this.encodeur.encode(data);
        data.close();
      } else {
        this._emettre(CODEC.ULAW16, encoderUlaw(r));
      }
    }
  }

  _emettre(codec, charge) {
    const paquet = encoderPaquetAudio(codec, this.seq, charge);
    this.seq = avanceSeq(this.seq);
    this.envoyes++;
    this.envoyer(paquet);
  }

  arreter() {
    if (!this.enCours && !this.flux) return;
    this.enCours = false;
    if (this.noeud) this.noeud.onaudioprocess = null;
    try { this.noeud?.disconnect(); } catch { /* déjà coupé */ }
    try { this.encodeur?.close(); } catch { /* déjà fermé */ }
    this.encodeur = null;
    this._liberer();
    this.dispatchEvent(new CustomEvent('niveau', { detail: 0 }));
  }

  _liberer() {
    this.flux?.getTracks().forEach((p) => p.stop()); // on coupe les pistes : le navigateur éteint le micro (pas un simple mute)
    this.flux = null;
  }
}

/** Réception d'une voix : décode (µ-law ou Opus), programme chaque trame sur la ligne de temps du tampon anti-gigue. */
export class LectureVoix extends EventTarget {
  constructor({ sortie, opus = false, dureeTrameS = TRAME_MS / 1000, semiDuplex = null }) {
    super();
    this.sortie = sortie;
    this.opus = opus;
    this.gigue = new TamponGigue({ dureeTrameS });
    this.semiDuplex = semiDuplex;
    this.sources = [];
    this.decodeur = null;
    this._fileOpus = []; // instants de lecture des trames Opus, dans l'ordre de sortie du décodeur
    this._tsDecodage = 0; // horodatage croissant (µs) exigé par le décodeur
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
          const quand = this._fileOpus.shift() ?? this.sortie.ctx.currentTime;
          this._planifier(limiteur(pcm), FREQ_OPUS, quand);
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
    if (p.codec === CODEC.OPUS48 && !this.decodeur) return; // ce téléphone ne sait pas le décoder : jeté
    const plan = this.gigue.arriver(p.seq, ctx.currentTime);
    if (plan.action !== 'jouer') return;
    if (plan.recaler) this.annuler();
    if (p.codec === CODEC.ULAW16) {
      this._planifier(limiteur(decoderUlaw(p.charge), 0.8), FREQ_ULAW, plan.quand);
      return;
    }
    const trames = decoderTramesOpus(p.charge);
    if (!trames) return;
    trames.forEach((trame, k) => {
      this._fileOpus.push(plan.quand + k * 0.02);
      try {
        this.decodeur.decode(new EncodedAudioChunk({ type: 'key', timestamp: this._tsDecodage, data: trame }));
        this._tsDecodage += 20000;
      } catch { this._fileOpus.pop(); }
    });
  }

  _planifier(pcm, freq, quand) {
    const ctx = this.sortie.ctx;
    if (!ctx) return;
    const echantillons = reechantillonner(pcm, freq, ctx.sampleRate);
    const tampon = ctx.createBuffer(1, echantillons.length, ctx.sampleRate);
    tampon.copyToChannel(echantillons, 0);
    const src = ctx.createBufferSource();
    src.buffer = tampon;
    src.connect(this.sortie.gain);
    const debut = Math.max(quand, ctx.currentTime);
    src.start(debut);
    src.onended = () => { this.sources = this.sources.filter((s) => s !== src); };
    this.sources.push(src);
    this.semiDuplex?.marquer(ctx.currentTime, tampon.duration);
    this.dispatchEvent(new CustomEvent('niveau', { detail: niveauRms(pcm) }));
  }

  /** Coupe ce qui est programmé (rattrapage, arrêt d'urgence, liaison perdue). */
  annuler() {
    for (const s of this.sources) { try { s.stop(); } catch { /* déjà arrêté */ } }
    this.sources = [];
    this._fileOpus = [];
    this.gigue.vider();
  }

  arreter() {
    this.annuler();
    try { this.decodeur?.close(); } catch { /* déjà fermé */ }
    this.decodeur = null;
  }
}

/**
 * Côté PC : « Parler » (le micro du PC, appui maintenu, joué par le téléphone) et « Écouter le rover » (le micro du téléphone,
 * joué ici). `transport` fournit : demanderAudio(on), ecouter(on), envoyerVoix(octets), et émet « voix » (paquets reçus) et
 * « audioetat » (état du téléphone). Événements émis : « etat » ({ parle, ecoute, distant, raison }), « niveau » ({ source, valeur }).
 * Semi-duplex : pendant l'appui sur « Parler », la voix du rover n'est pas jouée (pas de larsen sur le PC).
 */
export class ControleurMicroPc extends EventTarget {
  constructor({ transport, peutParler = () => true }) {
    super();
    this.t = transport;
    this.sortie = new SortieAudio();
    this.peutParler = peutParler;
    this.prise = new PriseDeParole({ peutParler: () => this.peutParler(), surChangement: (etat, raison) => this._evt(raison) });
    this.emission = null;
    this.voix = null;
    this.ecouteVoulue = false;
    this.distant = { hautParleur: false, micro: false, opus: false };
    this.opusLocal = false;
    this._opusPret = opusDisponible().then((v) => { this.opusLocal = v; });
    transport.addEventListener('voix', (ev) => { if (this.ecouteVoulue && this.prise.etat !== 'parle') this.voix?.recevoir(ev.detail); });
    transport.addEventListener('audioetat', (ev) => { this.distant = ev.detail; this._evt(); });
  }

  _evt(raison = '') {
    this.dispatchEvent(new CustomEvent('etat', { detail: { parle: this.prise.etat === 'parle', ecoute: this.ecouteVoulue, distant: this.distant, raison } }));
  }

  /** Appui sur « Parler » : le micro du PC s'ouvre ici, et seulement tant que le bouton est enfoncé. */
  async appuyerParler() {
    if (this.prise.etat === 'parle') return true;
    if (!this.prise.appuyer()) return false;
    this.t.demanderAudio(true);
    this.sortie.assurer();
    await this._opusPret;
    if (this.prise.etat !== 'parle') return false; // relâché pendant l'attente : le micro ne s'ouvre pas
    const emission = new EmissionMicro({
      envoyer: (p) => this.t.envoyerVoix(p),
      estEnvoiPermis: () => this.prise.etat === 'parle',
      opus: this.opusLocal && this.distant.opus,
    });
    emission.addEventListener('niveau', (ev) => this.dispatchEvent(new CustomEvent('niveau', { detail: { source: 'parole', valeur: niveauAffiche(ev.detail) } })));
    this.emission = emission;
    try {
      await emission.demarrer(this.sortie);
      if (this.prise.etat !== 'parle') { emission.arreter(); return false; } // relâché pendant l'ouverture du micro
      return true;
    } catch (e) {
      this.emission = null;
      this.prise.couper('micro du PC indisponible');
      this._evt(`micro du PC indisponible : ${e?.message ?? e}`);
      return false;
    }
  }

  /** Relâchement de « Parler » : le micro du PC se coupe aussitôt (pistes arrêtées). */
  relacher(raison = 'relache') {
    this.emission?.arreter();
    this.emission = null;
    this.prise.relacher(raison);
    if (!this.ecouteVoulue) this.t.demanderAudio(false);
  }

  /** « Écouter le rover » : le téléphone envoie son micro, si son interrupteur est activé sur le téléphone. */
  async ecouter(on) {
    this.ecouteVoulue = !!on;
    if (on) {
      this.t.demanderAudio(true);
      this.sortie.assurer();
      await this._opusPret;
      if (!this.voix) {
        this.voix = new LectureVoix({ sortie: this.sortie, opus: this.opusLocal });
        this.voix.addEventListener('niveau', (ev) => this.dispatchEvent(new CustomEvent('niveau', { detail: { source: 'ecoute', valeur: niveauAffiche(ev.detail) } })));
        await this.voix.demarrer();
      }
    } else {
      this.voix?.arreter();
      this.voix = null;
      if (this.prise.etat !== 'parle') this.t.demanderAudio(false);
    }
    this.t.ecouter(this.ecouteVoulue);
    this._evt();
  }

  /** Coupure immédiate (liaison perdue, arrêt d'urgence, blur, écran caché) : envoi, écoute et lecture s'arrêtent. */
  coupeTout(raison) {
    this.emission?.arreter();
    this.emission = null;
    this.prise.couper(raison);
    this.voix?.arreter();
    this.voix = null;
    const etait = this.ecouteVoulue;
    this.ecouteVoulue = false;
    this.t.demanderAudio(false);
    if (etait) this.t.ecouter(false);
    this._evt(raison);
  }
}
