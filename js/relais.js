// relais.js — côté TÉLÉPHONE (posé sur le rover) : il garde la liaison Bluetooth avec le rover et la prolonge par Internet
// vers un poste de contrôle (PC), par un relais MQTT public et un code (relais-mqtt.js). Il ne fait que transmettre :
//   1. le poste n'a pas le droit à tout (pas de mise à jour du firmware, ni de redémarrage…) : voir relais-regles.js ;
//   2. si le poste se tait alors qu'une consigne de marche est en cours (500 ms), le téléphone arrête le rover ;
//   3. si la liaison avec le relais se coupe, le téléphone arrête le rover (3 STOP) et se reconnecte.

import { SessionMqtt } from './relais-mqtt.js';
import { autoriserVersRover, VeilleurSilence, T_RELAIS, T_HELLO, T_VIDEO, T_VIDEO_INFO, T_SUIVI, SUIVI, decoderDistanceSuivi, ETAT_RELAIS, decoderZoom, decoderExposition, decoderTaille, T_SON, T_AUDIO, decoderSon, decoderAudio, encoderAudioEtat, T_ECRAN, decoderEcran, encoderVoixStat } from './relais-regles.js';
import { EmetteurVideo } from './relais-video.js';
import { encoderStop, T } from './protocole.js';
import { RELAIS_MQTT } from './mqtt-mini.js';
import { SortieAudio, EmissionMicro, LectureVoix, SemiDuplex, opusDisponible, CODEC, demanderMicro, messageErreurMicro, lireVolumeVoix, ecrireVolumeVoix, VOLUME_SONS_DEFAUT } from './micro-pc.js';

// Stockage local (préférences du téléphone) : peut être indisponible (navigation privée, données bloquées).
function stockage() { try { return globalThis.localStorage ?? null; } catch { return null; } }
import { LecteurSonsTel, FiltreSons } from './sons-rover.js';

const TAILLE_MAX_EN_ATTENTE = 48 * 1024; // au-delà, on jette la télémétrie (la liaison ne suit pas)

export class Relais extends EventTarget {
  /** @param {() => import('./transport.js').Transport | null} fournirTransport  le transport du rover à relayer */
  /** @param {object} options  suivi : le contrôleur du suivi caméra (suivi-camera.js), s'il existe */
  constructor(fournirTransport, { horloge = () => performance.now(), suivi = null } = {}) {
    super();
    this.fournir = fournirTransport;
    this.horloge = horloge;
    this.suivi = suivi;
    this.session = new SessionMqtt({ role: 'telephone' });
    this.veilleur = new VeilleurSilence(500);
    this.etat = 'prepare'; // prepare -> attente (relais connecté, PC pas encore là) -> actif (le PC pilote) -> arrete
    this.refusees = 0;
    this.dernierRefus = '';
    this.recues = 0;
    this.transmises = 0;
    this.code = '';
    this._minuterie = null;
    this._ecouteTrame = null;
    this._ecouteEtat = null;
    this._transport = null;
    this.emetteur = null;
    this._dernierDuPC = 0;
    // Son (voix et banque de sons). Tout est coupé au départ : haut-parleur et micro sont des interrupteurs du téléphone.
    this.sortie = new SortieAudio();
    this.sons = new LecteurSonsTel({ sortie: this.sortie });
    this._filtreSons = new FiltreSons(); // anti-spam : même id < 600 ms, 4 sons par seconde au plus
    this.semi = new SemiDuplex(0.4); // pendant la voix du PC, le micro du téléphone ne renvoie pas le son
    this.sessionAudio = null;
    this.voix = null;
    this.micro = null;
    this.haut = true; // haut-parleur du rover : actif d'office (tout est actif par défaut, rien à activer à la main)
    this.micOn = false; // micro du rover : ouvert seulement pendant l'ordre « écouter » du PC, jamais autrement
    this._micEnCours = false;
    this.microAutorise = null; // null = pas encore demandé, true = accordé, false = refusé
    this._sonPret = false;
    this._volumeLu = false;
    this.ecoute = false; // le PC écoute-t-il le micro du téléphone ? (demandé par le PC)
    this.opusOk = false;
    this._opusPret = opusDisponible().then((v) => { this.opusOk = v; }); // Opus décodé et encodé ici ? (sinon µ-law)
  }

  /** Millisecondes depuis le dernier signe du PC (null si jamais vu). Le PC envoie un signe au moins toutes les 2 s. */
  get pcSilenceMs() { return this._dernierDuPC ? performance.now() - this._dernierDuPC : null; }

  /** Ordre du PC « écran noir » (1) ou « écran allumé » (0) : décidé par l'application du téléphone (ecran-noir.js). */
  _commandeEcran(trame) {
    const o = decoderEcran(trame);
    if (o) this.dispatchEvent(new CustomEvent('ecran', { detail: o }));
  }

  /** Se connecte au relais avec ce code et attend le PC. */
  async demarrer(code) {
    this.code = String(code);
    this._preparerSon(); // dans le clic du lancement : le contexte audio est créé et repris ; le premier toucher le reprend au besoin
    this._demanderMicroTel(); // permission du micro demandée tout de suite, pas en pleine parole
    this._lier();
    this.etat = 'attente';
    this._signaler(`Connexion au relais Internet (code ${this.code})…`);
    this._dernierRelaisOuvert = performance.now();
    // Filet : si AUCUN relais n'est joignable pendant 45 s (changements de réseau en série, état bloqué), on reconstruit toute
    // la session à neuf : nouvelles connexions, nouveaux délais, plus rien d'hérité.
    clearInterval(this._filet);
    this._filet = setInterval(() => {
      if (this.etat === 'arrete') { clearInterval(this._filet); return; }
      if (this.session.ouvert) this._dernierRelaisOuvert = performance.now();
      else if (performance.now() - this._dernierRelaisOuvert > 45000) this._reconstruireSession();
    }, 5000);
    await this.session.demarrer(code);
  }

  _lier() {
    this.session.addEventListener('journal', (ev) => this._signaler(ev.detail));
    this.session.addEventListener('ouvert', () => this._relaisOuvert());
    this.session.addEventListener('ferme', () => this._relaisPerdu());
    this.session.addEventListener('trame', (ev) => this._depuisPoste(ev.detail));
  }

  async _reconstruireSession() {
    this._signaler('Aucun relais joignable depuis 45 s : tout est reconstruit…');
    this._dernierRelaisOuvert = performance.now();
    this.session.fermer();
    this.session = new SessionMqtt({ role: 'telephone' });
    this._lier();
    await this.session.demarrer(this.code);
  }

  _relaisOuvert() {
    this._retirerEcouteurs();
    this._transport = this.fournir();
    if (this._transport) {
      this._ecouteTrame = (ev) => this._versPoste(ev.detail);
      this._ecouteEtat = () => this._direEtatRover();
      this._transport.addEventListener('trame', this._ecouteTrame);
      this._transport.addEventListener('etat', this._ecouteEtat);
    }
    this.veilleur = new VeilleurSilence(500);
    clearInterval(this._minuterie);
    this._minuterie = setInterval(() => this._surveiller(), 100);
    this.etat = 'attente';
    this._signaler(`Relais connecté (code ${this.code}) : en attente du PC…`);
    this._direEtatRover();
  }

  _relaisPerdu() {
    if (this.etat === 'arrete') return;
    this.suivi?.desactiver('liaison avec le relais perdue');
    this._couperAudio('liaison avec le relais perdue');
    this._arreterRover(3);
    this._retirerEcouteurs();
    clearInterval(this._minuterie);
    this.emetteur?.arreter();
    this.etat = 'attente';
    this._signaler('Liaison avec le relais perdue : rover arrêté, reconnexion…');
  }

  _direEtatRover() {
    const ok = !!this._transport?.connecte;
    this.session.envoyer(Uint8Array.of(T_RELAIS, ok ? ETAT_RELAIS.ROVER_CONNECTE : ETAT_RELAIS.ROVER_ABSENT));
    if (!ok) this.veilleur = new VeilleurSilence(500);
  }

  _depuisPoste(trame) {
    this._dernierDuPC = performance.now();
    if (this.etat !== 'actif') { this.etat = 'actif'; this._signaler('PC connecté : il pilote le rover.'); }
    if (trame[0] === T_VIDEO) { this._commandeVideo(trame); return; }
    if (trame[0] === T_SUIVI) { this._commandeSuivi(trame); return; } // jamais transmis au rover
    if (trame[0] === T_SON) { this._commandeSon(trame); return; } // banque de sons : jamais transmis au rover
    if (trame[0] === T_AUDIO) { this._commandeAudio(trame); return; } // voix : jamais transmis au rover
    if (trame[0] === T_ECRAN) { this._commandeEcran(trame); return; } // voile noir du téléphone : jamais transmis au rover
    if (trame[0] === 0x10) this.dispatchEvent(new CustomEvent('attention')); // texte du PC : le téléphone le signale (il est transmis au rover ci-dessous)
    if (trame[0] === T.URGENCE) this._couperAudio("arrêt d'urgence du PC");
    // Le PC reprend la main (manette, arrêt, urgence) : le suivi s'arrête avant que la commande ne parte.
    if ((trame[0] === T.MANETTE || trame[0] === T.STOP || trame[0] === T.URGENCE) && this.suivi?.actif) this.suivi.desactiver('commande du PC');
    if (trame[0] === T_HELLO) { this._direEtatRover(); return; } // le poste vient d'arriver : il attend l'état du rover
    this.recues++;
    if (!autoriserVersRover(trame)) {
      this.refusees++;
      this.dernierRefus = trame[0] === 0x10 ? `texte « ${new TextDecoder().decode(trame.subarray(1, 40))} »` : `trame 0x${trame[0]?.toString(16)}`;
      this._signaler();
      return;
    }
    this.veilleur.vu(trame, this.horloge());
    const t = this._transport;
    if (!t?.connecte) { this._direEtatRover(); return; }
    t.envoyer(trame);
    this.transmises++;
  }

  /** Trame T_VIDEO du PC : [1, relais] démarre, [0] arrête, [2] caméra suivante, [3] nouvelle image clé, [4, fps] cadence 30 ou 60, [5, 0|1] taille 720 ou 1080. */
  _commandeVideo(trame) {
    const code = trame[1], o = trame[2];
    const e = this.emetteur;
    if (code >= 5 && code <= 9) this.dispatchEvent(new CustomEvent('reglagevideo')); // réglage caméra : l'écran ne s'éteint pas pendant ce temps
    if (code === 1) this._video(true, o ?? 0);
    else if (code === 0) this._video(false);
    else if (code === 2) e?.suivante();
    else if (code === 3) e?.forcerCle();
    else if (code === 4) e?.reglerFps(o ?? 30);
    else if (code === 5) e?.reglerQualite({ hauteur: decoderTaille(o ?? 0) });
    else if (code === 6) e?.reglerZoom(decoderZoom(o ?? 10));
    else if (code === 7) e?.reglerTorche(o === 1);
    else if (code === 8) e?.reglerMise(o === 1);
    else if (code === 9) e?.reglerExposition(decoderExposition(o ?? 8));
  }

  /** Suivi caméra demandé par le PC : [0xF4, 1] activer, [0xF4, 0] arrêter, [0xF4, 2, d] distance cible en dm. */
  _commandeSuivi(trame) {
    const s = this.suivi;
    if (!s) return;
    if (trame[1] === SUIVI.ACTIVER) s.activer();
    else if (trame[1] === SUIVI.ARRETER) s.desactiver('demandé par le PC');
    else if (trame[1] === SUIVI.DISTANCE) s.fixerDistance(decoderDistanceSuivi(trame[2]));
  }

  /** Le PC demande (ou n'a plus besoin de) la caméra du téléphone. */
  _video(actif, indiceRelais = 0) {
    if (actif) {
      if (this.emetteur && this.emetteur.indiceRelais !== indiceRelais) { this.emetteur.fermer(); this.emetteur = null; } // le poste a changé de relais
      if (!this.emetteur) {
        this.emetteur = new EmetteurVideo(this.code, indiceRelais);
        this.emetteur.addEventListener('journal', (ev) => this._signaler(ev.detail));
        this.emetteur.addEventListener('info', (ev) => this.session.envoyer(Uint8Array.from([T_VIDEO_INFO, ...new TextEncoder().encode(ev.detail).slice(0, 80)])));
        // JSON des capacités : jamais tronqué (le nom l'est déjà à 40 caractères)
        this.emetteur.addEventListener('capacites', (ev) => this.session.envoyer(Uint8Array.from([T_VIDEO_INFO, ...new TextEncoder().encode(ev.detail)])));
      }
      this.emetteur.demarrer();
    } else this.emetteur?.arreter();
  }

  _versPoste(trame) {
    if (this.etat !== 'actif') return; // personne à qui parler
    if (this.session.enAttente > TAILLE_MAX_EN_ATTENTE && trame[0] !== T.TEXTE_ROVER) return; // liaison saturée : pas d'arriéré
    this.session.envoyer(trame);
  }

  _surveiller() {
    // Le PC envoie au moins un « je suis là » toutes les 2 s : 8 s de silence = liaison morte (réseau coupé de son côté) ;
    // on refait les connexions et on repasse en attente (le rover est déjà arrêté par le veilleur s'il roulait).
    if (this.etat === 'actif' && this._dernierDuPC && this.horloge() - this._dernierDuPC > 8000) {
      this._dernierDuPC = 0;
      this.etat = 'attente';
      this._couperAudio('PC silencieux depuis 8 s');
      this._signaler('Le PC ne répond plus depuis 8 s : reconnexion, en attente…');
      this.session.reconnecter();
    }
    if (this.veilleur.verifier(this.horloge())) {
      this._couperAudio('le PC ne répond plus');
      this._arreterRover(1);
      this.session.envoyer(Uint8Array.of(T_RELAIS, ETAT_RELAIS.ARRET_SILENCE));
      this._signaler('Le PC ne répond plus : le rover est arrêté.');
    }
  }

  // -- Son : banque de sons et voix, dans les deux sens. Tout est coupé au départ ; les interrupteurs sont sur le téléphone. --

  /** Haut-parleur du rover (interrupteur du téléphone). À appeler depuis un clic : le navigateur autorise alors le son. */
  /** Haut-parleur du rover : actif d'office. Le téléphone peut le couper lui-même ; le PC ne l'active pas à sa place. */
  async reglerHautParleur(on) {
    this.haut = !!on;
    if (this.haut) { this._preparerSon(); await this._opusPret; }
    else { this.voix?.annuler(); this.sons.arreter(); }
    this._etatAudio();
  }

  /** Son du téléphone : contexte audio créé ou repris (il faut un geste de l'utilisateur), volume mémorisé, banque de sons préchargée. */
  _preparerSon() {
    if (!this._volumeLu) { // volumes de départ : sons comme avant (0,8), voix mémorisée (1 par défaut)
      this._volumeLu = true;
      this.sortie.reglerVolume(VOLUME_SONS_DEFAUT);
      this.sortie.reglerVolumeVoix(lireVolumeVoix(stockage()));
    }
    const ctx = this.sortie.assurer();
    if (ctx && !this._sonPret) {
      this._sonPret = true;
      ctx.addEventListener?.('statechange', () => this._majSon());
      this._opusPret.then(async () => { await this.sons.charger(); this.sons.precharger(this.sortie.ctx).catch(() => {}); }).catch(() => {});
    }
    this._majSon();
    return ctx;
  }

  /** Dit à l'application si le son est suspendu (il faut toucher l'écran) ou absent (navigateur sans audio). */
  _majSon() {
    const ctx = this.sortie.ctx;
    this.dispatchEvent(new CustomEvent('son', { detail: { suspendu: !!ctx && ctx.state === 'suspended', absent: !ctx } }));
  }

  /** Premier toucher de l'écran : reprend le son si le navigateur l'avait suspendu. */
  toucheEcran() { this._preparerSon(); }

  /** Permission du micro du téléphone, demandée au lancement. Le micro lui-même ne s'ouvre que sur ordre du PC. */
  async _demanderMicroTel() {
    if (this.microAutorise !== null) return;
    try {
      const flux = await demanderMicro();
      flux.getTracks().forEach((p) => p.stop());
      this.microAutorise = true;
    } catch (e) {
      this.microAutorise = false;
      this._signaler(`Micro du téléphone : ${messageErreurMicro(e)}. Le PC ne pourra pas écouter le rover.`);
    }
  }

  /** Micro du rover : ouvert seulement pendant l'ordre « écouter » du PC (aucun interrupteur à activer ici). */
  async reglerMicro(on) {
    if (!on) {
      this.micOn = false;
      this.micro?.arreter();
      this.micro = null;
      this._etatAudio();
      return;
    }
    if (this.micOn || this._micEnCours) return;
    this._micEnCours = true;
    try {
      await this._opusPret;
      this._preparerSon();
      this.micOn = true;
      if (!this.micro) {
        this.micro = new EmissionMicro({
          envoyer: (p) => this.sessionAudio?.envoyerAudio(p, p[0] & 0x0f), // contre-pression : un paquet qui s'accumule est jeté
          estEnvoiPermis: () => this.ecoute && !!this.sessionAudio?.ouvert,
          codec: this.opusOk ? CODEC.OPUS48 : CODEC.PCM16, // PCM 16 bits 16 kHz plutôt que µ-law 8 bits
          semiDuplex: this.semi,
        });
      }
      try { await this.micro.demarrer(this.sortie); } catch (e) {
        this.micOn = false;
        this.micro = null;
        this._signaler(`Micro du téléphone indisponible : ${messageErreurMicro(e)}.`);
      }
    } finally {
      this._micEnCours = false;
      if (this.micOn && !this.ecoute) this.reglerMicro(false); // l'ordre « écouter » a été retiré pendant l'ouverture
      this._etatAudio();
    }
  }

  /** Volume des sons du téléphone (0…1), curseur « Volume des sons ». Ne touche pas à la voix. Non mémorisé (comme avant). */
  reglerVolume(v) { this.sortie.reglerVolume(v); }

  /** Volume de la voix du PC (0…1), curseur « Volume de la voix » : seul le bus voix bouge ; mémorisé sous roveros.voix.volume. */
  reglerVolumeVoix(v) { this.sortie.reglerVolumeVoix(v); ecrireVolumeVoix(stockage(), v); }

  /** Écran caché (téléphone verrouillé, autre application) : le micro du téléphone se coupe, par précaution. */
  surVisibilite(cachee) { if (cachee && this.micOn) this.reglerMicro(false); }

  /** Coupure immédiate de tout le son (liaison perdue, arrêt d'urgence, PC silencieux, relais arrêté). Interrupteurs remis à « coupé ». */
  _couperAudio(raison) {
    const avant = this.micOn || !!this.sessionAudio || !!this.voix;
    this.ecoute = false; // le haut-parleur reste actif : il ne sert qu'à la voix et aux sons que le PC envoie
    this.micOn = false;
    this.micro?.arreter();
    this.micro = null;
    this.sons.arreter();
    this.voix?.arreter();
    this.voix = null;
    this.sessionAudio?.fermer();
    this.sessionAudio = null;
    this._arreterStatsVoix();
    if (avant) { this._signaler(`Son coupé : ${raison}.`); this._etatAudio(); }
  }

  /** Le PC ouvre la voie audio (écoute ou parole) : une session MQTT propre, sur le relais demandé. */
  async _ouvrirAudio(indice) {
    if (this.sessionAudio) return;
    const session = new SessionMqtt({ role: 'telephone', flux: 'audio', relais: [RELAIS_MQTT[indice] ?? RELAIS_MQTT[0]] });
    this.sessionAudio = session;
    await this._opusPret;
    this._preparerSon();
    if (this.sessionAudio !== session) return; // fermée entre-temps
    // La voix a son propre bus (gain ×1,5 et limiteur) : le volume des sons ne la touche pas, et inversement
    this.voix = new LectureVoix({ sortie: this.sortie, opus: this.opusOk, semiDuplex: this.semi, destination: this.sortie.busVoix() });
    await this.voix.demarrer();
    session.addEventListener('trame', (ev) => { if (this.haut) this.voix?.recevoir(ev.detail); });
    session.addEventListener('ouvert', () => this._etatAudio());
    session.addEventListener('ferme', () => this._etatAudio());
    session.demarrer(this.code).catch(() => {});
    this._demarrerStatsVoix();
    this._etatAudio();
  }

  /** Pendant la voix du PC, le téléphone renvoie au PC, chaque seconde, ce qu'il reçoit (pertes, retards, tampon). */
  _demarrerStatsVoix() {
    clearInterval(this._statsVoix);
    this._statsVoix = setInterval(() => { if (this.voix) this.session.envoyer(encoderVoixStat(this.voix.statistiques())); }, 1000);
  }

  _arreterStatsVoix() { clearInterval(this._statsVoix); this._statsVoix = null; }

  _fermerAudio() {
    this.ecoute = false;
    this.reglerMicro(false);
    this._arreterStatsVoix();
    this.sessionAudio?.fermer();
    this.sessionAudio = null;
    this.voix?.arreter();
    this.voix = null;
    this._etatAudio();
  }

  /** Ordres du PC : [0xF6, 1, relais] ouvrir, [0xF6, 0] fermer, [0xF6, 2, 0|1] écouter le micro du téléphone. */
  _commandeAudio(trame) {
    const a = decoderAudio(trame);
    if (!a) return;
    if (a.action === 'ouvrir') this._ouvrirAudio(a.indice);
    else if (a.action === 'fermer') this._fermerAudio();
    else if (a.action === 'ecoute') { this.ecoute = a.on; this.reglerMicro(!!a.on); this._etatAudio(); }
  }

  /** Ordres de la banque de sons : jouer (identifiant), arrêter, volume demandé. Le son se joue depuis le cache du téléphone. */
  _commandeSon(trame) {
    const s = decoderSon(trame);
    if (!s) return;
    if (s.action === 'arreter') this.sons.arreter();
    else if (s.action === 'volume') this.sons.reglerDemande(s.gain);
    else if (s.action === 'jouer') {
      const r = this._filtreSons.accepter(s.id, s.enPlus);
      const env = this.session.dernierEnvoi ?? {};
      this._signaler(`son TEL id=${s.id}${s.enPlus ? ' (en plus)' : ''} relais=${env.relais ?? '?'} seq=${env.seq ?? '?'} epoque=${env.epoque ?? '?'} ${r.ok ? 'accepte' : 'ignore ' + r.raison}`);
      if (!r.ok) return; // doublon de moins de 600 ms ou plus de 4 sons par seconde
      if (!this.haut) { this._signaler('Son ignoré : haut-parleur du rover coupé sur le téléphone.'); return; }
      this.sons.jouer(s.id, { enPlus: s.enPlus }).then((ok) => { if (!ok) this._signaler(`Son « ${s.id} » introuvable sur le téléphone.`); }).catch(() => {});
    }
  }

  /** Dit au PC ce qui est en service ici (haut-parleur, micro en envoi, décodage Opus). Ne concerne que la voix. */
  _etatAudio() {
    const envoi = !!(this.micOn && this.ecoute && this.sessionAudio?.ouvert && this.micro?.enCours);
    const voie = !!this.sessionAudio?.ouvert;
    this.session.envoyer(encoderAudioEtat(this.haut, envoi, this.opusOk, true, voie)); // Opus et PCM décodés ; voie ouverte = poignée de main
    this.dispatchEvent(new CustomEvent('audio', { detail: { haut: this.haut, micOn: this.micOn, envoi, ecoute: this.ecoute, voie, opus: this.opusOk, sons: this.sons.sons.length } }));
  }

  _arreterRover(n = 3) {
    const t = this._transport;
    if (!t?.connecte) return;
    for (let i = 0; i < n; i++) t.envoyer(encoderStop());
  }

  _retirerEcouteurs() {
    if (this._transport) {
      if (this._ecouteTrame) this._transport.removeEventListener('trame', this._ecouteTrame);
      if (this._ecouteEtat) this._transport.removeEventListener('etat', this._ecouteEtat);
    }
    this._ecouteTrame = this._ecouteEtat = null;
  }

  /** L'utilisateur arrête le relais. */
  arreter() {
    if (this.etat === 'arrete') return;
    this._couperAudio('relais arrêté');
    this._arreterRover(3);
    this._retirerEcouteurs();
    clearInterval(this._minuterie);
    clearInterval(this._filet);
    this.etat = 'arrete';
    this.suivi?.desactiver('relais arrêté');
    this.emetteur?.fermer();
    this.session.fermer();
    this._signaler('Relais arrêté.');
  }

  _signaler(message = '') {
    this.dispatchEvent(new CustomEvent('etat', { detail: { etat: this.etat, message, refusees: this.refusees, dernierRefus: this.dernierRefus, recues: this.recues } }));
  }
}
