// transport-relais.js — côté POSTE DE CONTRÔLE (PC) : le rover est joint par un téléphone posé dessus, à travers un relais
// Internet public (relais-mqtt.js), avec un simple code (0001 par défaut). Même interface que les autres transports :
// l'application ne voit pas la différence (clavier, carte, journal…).
//
// « connecté » = le relais est joint ET le téléphone a répondu qu'il tient le rover (trame de service, relais-regles.js).

import { Transport } from './transport.js';
import { SessionMqtt } from './relais-mqtt.js';
import { T_RELAIS, T_HELLO, T_VIDEO, T_VIDEO_INFO, T_SUIVI, SUIVI, ETAT_RELAIS, VIDEO, encoderZoom, encoderExposition, lireInfoVideo, encoderTaille, encoderDistanceSuivi, T_AUDIO_ETAT, decoderAudioEtat, encoderAudioOuvrir, encoderAudioFermer, encoderAudioEcoute, encoderSonJouer, encoderSonArreter, encoderSonVolume, encoderEcran, T_VOIX_STAT, decoderVoixStat } from './relais-regles.js';
import { RecepteurVideo } from './relais-video.js';
import { RELAIS_MQTT } from './mqtt-mini.js';
import { SEUIL_COMMANDES_OCTETS } from './micro-pc.js';
import { FiltreSons } from './sons-rover.js';

export class TransportRelais extends Transport {
  constructor() {
    super('relais');
    // Le téléphone remet lui-même les ordres au rythme du Bluetooth (et ne garde que la dernière manette) : inutile de les
    // espacer de 41 ms ici, ça ajoutait jusqu'à 41 ms de retard à chaque ordre.
    this.intervalleMin = 12;
    this.session = new SessionMqtt({ role: 'poste' });
    this._lierSession();
    this.code = '';
    this.roverPresent = false;
    this._voulu = false;
    this._vuTelephone = false;
    this._accueil = null;
    this.recepteur = null;
    this._derniereTrame = 0;
    this._veille = null;
    this._videoVoulu = false;
    this._relanceVideo = null;
    this.sessionAudio = null; // voie audio (voix et écoute), ouverte tant que le PC écoute ou parle
    this._relanceAudio = null;
    this._ecouteAudio = false;
    this._cadenceN = 0;
    this._cadenceT0 = performance.now();
    this._filtreSons = new FiltreSons();
    this.journalSons = []; // dernières lignes du journal des ordres de son (200 au plus)

  }

  _lierSession() {
    this.session.addEventListener('journal', (ev) => { if (this._voulu && this.etat !== 'connecte') this._changerEtat('connexion', ev.detail); });
    this.session.addEventListener('ouvert', () => {
      if (!this._voulu) return;
      this._vuTelephone = false;
      this._changerEtat('connexion', `Relais connecté (code ${this.code}) : recherche du téléphone…`);
      this._direBonjour();
    });
    this.session.addEventListener('ferme', () => {
      this.roverPresent = false;
      clearInterval(this._accueil);
      if (this._voulu) this._changerEtat('reconnexion', 'Liaison avec le relais perdue, reconnexion…');
    });
    this.session.addEventListener('trame', (ev) => this._depuisTelephone(ev.detail));
  }

  /** Se connecte au relais avec ce code ; le reste est automatique. */
  async rejoindre(code) {
    this.code = String(code);
    this._voulu = true;
    // Battement : un « je suis là » toutes les 2 s (le téléphone répond par l'état du rover) ; si RIEN n'arrive du téléphone
    // pendant 5 s (le rover envoie 20 trames d'état par seconde) la liaison est morte : on refait les connexions.
    clearInterval(this._veille);
    this._derniereTrame = performance.now();
    this._dernierRelaisOuvert = performance.now();
    this._veille = setInterval(() => {
      if (!this._voulu) return;
      // Filet : aucun relais joignable depuis 45 s -> on reconstruit toute la session à neuf (plus rien d'hérité).
      if (this.session.ouvert) this._dernierRelaisOuvert = performance.now();
      else if (performance.now() - this._dernierRelaisOuvert > 45000) this._reconstruire();
      if (this.etat === 'connecte') {
        this.session.envoyer(Uint8Array.of(T_HELLO));
        if (performance.now() - this._derniereTrame > 5000) {
          this._vuTelephone = false;
          this._changerEtat('reconnexion', 'Plus de nouvelles du téléphone (réseau coupé ?) : reconnexion…');
          this.session.reconnecter();
          this._direBonjour();
        }
      }
    }, 2000);
    this._changerEtat('connexion', `Connexion au relais Internet (code ${this.code})…`);
    await this.session.demarrer(code);
  }

  async connecter() { /* tout se fait dans rejoindre() */ }

  async _reconstruire() {
    this._dernierRelaisOuvert = performance.now();
    this._changerEtat('reconnexion', 'Aucun relais joignable depuis 45 s : tout est reconstruit…');
    this.session.fermer();
    this.session = new SessionMqtt({ role: 'poste' });
    this._lierSession();
    this._vuTelephone = false;
    await this.session.demarrer(this.code);
  }

  /**
   * Retour vidéo du téléphone : `surImage(blob)` reçoit chaque image JPEG. Le téléphone ne filme que tant qu'on le demande ;
   * la demande est renvoyée toutes les 3 s tant qu'aucune image n'est arrivée (le téléphone peut arriver après nous).
   */
  async demanderVideo(actif, surImage) {
    this._videoVoulu = actif;
    clearInterval(this._relanceVideo);
    if (!actif) {
      this.session.envoyer(Uint8Array.of(T_VIDEO, 0));
      this.recepteur?.fermer();
      this.recepteur = null;
      return;
    }
    if (!this.recepteur) {
      this._indiceVideo = this.session.relaisPourVideo();
      const compte = (blob) => { this._cadenceN++; return surImage(blob); }; // cadence vidéo mesurée (double flux)
      this.recepteur = new RecepteurVideo(this.code, compte, this._indiceVideo, () => this.session.envoyer(Uint8Array.of(T_VIDEO, 3)));
      await this.recepteur.demarrer();
    }
    // La connexion vidéo met un instant à s'ouvrir et le téléphone n'envoie d'image clé qu'à la demande : on redemande toutes les
    // 600 ms jusqu'à la première image (avant : toutes les 3 s, d'où une vidéo qui n'arrivait que bien après).
    this.recepteur.session.addEventListener('ouvert', () => this._envoyerDemandeVideo());
    this._envoyerDemandeVideo();
    this._relanceVideo = setInterval(() => {
      if (!this._videoVoulu || this.recepteur?.recues > 0) { clearInterval(this._relanceVideo); return; }
      this._envoyerDemandeVideo();
    }, 600);
  }

  /** Cadence de la vidéo : 30 ou 60 images par seconde. */
  reglerFps(fps) { this.session.envoyer(Uint8Array.of(T_VIDEO, 4, fps >= 60 ? 60 : 30)); }

  /** Taille de la vidéo : 720 ou 1080 (hauteur du plus petit côté). */
  reglerTaille(hauteur) { this.session.envoyer(Uint8Array.of(T_VIDEO, 5, encoderTaille(hauteur))); }

  /** Demande au téléphone de passer à la caméra suivante (grand-angle, etc.). */
  changerCamera() { this.session.envoyer(Uint8Array.of(T_VIDEO, 2)); }

  /** Réglages « pro » de la caméra du téléphone : bornés et ignorés côté téléphone si la caméra ne sait pas faire. */
  reglerZoom(z) { this.session.envoyer(Uint8Array.of(T_VIDEO, VIDEO.ZOOM, encoderZoom(z))); }
  reglerTorche(on) { this.session.envoyer(Uint8Array.of(T_VIDEO, VIDEO.TORCHE, on ? 1 : 0)); }
  reglerMise(verrou) { this.session.envoyer(Uint8Array.of(T_VIDEO, VIDEO.MISE, verrou ? 1 : 0)); }
  reglerExposition(ev) { this.session.envoyer(Uint8Array.of(T_VIDEO, VIDEO.EXPOSITION, encoderExposition(ev))); }

  /** Suivi caméra : le téléphone suit la personne (true) ou s'arrête (false). Désactivé au démarrage du téléphone. */
  suivreCamera(on) { this.session.envoyer(Uint8Array.of(T_SUIVI, on ? SUIVI.ACTIVER : SUIVI.ARRETER)); }

  /** Distance cible du suivi, en mètres (0,3 à 5). */
  reglerDistanceSuivi(m) { this.session.envoyer(Uint8Array.of(T_SUIVI, SUIVI.DISTANCE, encoderDistanceSuivi(m))); }

  /**
   * Voie audio (voix et écoute) : une session MQTT à part, ouverte tant que le PC écoute ou parle. Le téléphone reçoit l'ordre
   * d'ouverture, avec le relais choisi ici ; l'ordre est répété toutes les 1,5 s (un ordre perdu ne doit pas laisser la voie fermée).
   */
  demanderAudio(on) {
    clearInterval(this._relanceAudio);
    if (!on) {
      this.session.envoyer(encoderAudioFermer());
      this.sessionAudio?.fermer();
      this.sessionAudio = null;
      this.dispatchEvent(new CustomEvent('voieaudio', { detail: { ouverte: false } }));
      return;
    }
    if (!this.sessionAudio) {
      this._indiceAudio = this.session.relaisPourAudio(this._indiceVideo ?? null); // relais différent de la vidéo si possible
      const session = new SessionMqtt({ role: 'poste', flux: 'audio', relais: [RELAIS_MQTT[this._indiceAudio] ?? RELAIS_MQTT[0]] });
      session.addEventListener('trame', (ev) => this.dispatchEvent(new CustomEvent('voix', { detail: ev.detail })));
      session.addEventListener('ouvert', () => this.dispatchEvent(new CustomEvent('voieaudio', { detail: { ouverte: true } })));
      session.addEventListener('ferme', () => this.dispatchEvent(new CustomEvent('voieaudio', { detail: { ouverte: false } })));
      this.sessionAudio = session;
      session.demarrer(this.code).catch(() => {});
    }
    const ouvrir = () => {
      if (!this.sessionAudio || !this._voulu) return;
      this.session.envoyer(encoderAudioOuvrir(this._indiceAudio));
      if (this._ecouteAudio) this.session.envoyer(encoderAudioEcoute(true));
    };
    ouvrir();
    this._relanceAudio = setInterval(ouvrir, 1500);
  }

  /** Le PC écoute (ou non) le micro du téléphone ; le téléphone n'envoie que si son interrupteur est activé chez lui. */
  ecouter(on) {
    this._ecouteAudio = !!on;
    this.session.envoyer(encoderAudioEcoute(this._ecouteAudio));
  }

  /** Notre côté de la voie audio est ouvert (le téléphone annonce le sien à part, dans l'état audio). */
  voieAudioOuverte() { return !!this.sessionAudio?.ouvert; }

  /** Paquet de voix du PC vers le téléphone (false si la voie n'est pas ouverte). */
  envoyerVoix(octets) { return this.sessionAudio?.envoyerAudio(octets, octets[0] & 0x0f) ?? false; }

  /** Images vidéo reçues par seconde depuis l'appel précédent (mesure du double flux). */
  lireCadenceVideo(maintenant = performance.now()) {
    const dt = (maintenant - this._cadenceT0) / 1000;
    const ips = dt > 0 ? this._cadenceN / dt : 0;
    this._cadenceN = 0;
    this._cadenceT0 = maintenant;
    return ips;
  }

  /** Le socket des commandes est engorgé : les ordres du PC arrivent en retard au téléphone. */
  commandesEngorgees() { return this.session.enAttente > SEUIL_COMMANDES_OCTETS; }

  /** Indice du relais qui porte la voix (VPS3 d'abord, puis HiveMQ, jamais EMQX). Sert au choix de la durée des paquets. */
  relaisAudio() { return this._indiceAudio ?? this.session.relaisPourAudio(this._indiceVideo ?? null); }

  /** Banque de sons : un ordre court (identifiant), ou arrêt, ou volume demandé. Rien ne passe par la voie audio. */
  /** Ordre « jouer le son » : filtré (doublon de 600 ms, plafond de 4 par seconde) et journalisé, une ligne par ordre. */
  envoyerSon(id, enPlus = false) {
    const r = this._filtreSons.accepter(id, enPlus);
    this._journaliserSon({ id, enPlus, seq: this.session.seqProchain, epoque: this.session.epoque, relais: this.relaisAudio(), r, sens: 'PC' });
    if (!r.ok) return false;
    this.session.envoyer(encoderSonJouer(id, enPlus));
    return true;
  }

  _journaliserSon({ id, enPlus, seq, epoque, relais, r, sens }) {
    const ligne = `son ${sens} id=${id}${enPlus ? ' (en plus)' : ''} relais=${relais} seq=${seq} epoque=${epoque} ${r.ok ? 'envoye' : 'ignore ' + r.raison}`;
    this.journalSons.push(ligne);
    if (this.journalSons.length > 200) this.journalSons.shift();
    console.info(`[roveros] ${ligne}`);
    this.dispatchEvent(new CustomEvent('journalson', { detail: ligne }));
  }
  arreterSons() { this.session.envoyer(encoderSonArreter()); }
  volumeSons(gain) { this.session.envoyer(encoderSonVolume(gain)); }
  /** Écran du téléphone : noir (true) ou allumé (false). Le téléphone peut refuser le noir (urgence, réglage caméra, mode local). */
  demanderEcran(noir) { this.session.envoyer(encoderEcran(!!noir)); }

  _envoyerDemandeVideo() { if (this.etat === 'connecte') this.session.envoyer(Uint8Array.of(T_VIDEO, 1, this.recepteur?.indiceRelais ?? 0)); }

  /** Dit « je suis là » au téléphone jusqu'à ce qu'il réponde (il peut arriver avant ou après nous). */
  _direBonjour() {
    clearInterval(this._accueil);
    let n = 0;
    const dire = () => {
      if (this._vuTelephone || !this._voulu) { clearInterval(this._accueil); return; }
      if (++n === 8) this._changerEtat('connexion', `Relais connecté : aucun téléphone ne répond au code ${this.code}. Lancez « Relayer vers un PC » sur le téléphone, avec le même code.`);
      this.session.envoyer(Uint8Array.of(T_HELLO));
    };
    this._accueil = setInterval(dire, 1000);
    dire();
  }

  _depuisTelephone(trame) {
    this._derniereTrame = performance.now();
    if (trame[0] === T_VIDEO_INFO) {
      const info = lireInfoVideo(new TextDecoder().decode(trame.subarray(1)));
      this.dispatchEvent(info.cam ? new CustomEvent('capacites', { detail: info.cam }) : new CustomEvent('videoinfo', { detail: info.texte }));
      return;
    }
    if (trame[0] === T_AUDIO_ETAT) { // état du téléphone (haut-parleur, micro en envoi) : jamais transmis au rover
      const e = decoderAudioEtat(trame);
      if (e) this.dispatchEvent(new CustomEvent('audioetat', { detail: e }));
      return;
    }
    if (trame[0] === T_VOIX_STAT) { // mesure de réception de notre voix, vue par le téléphone : jamais transmise au rover
      const s = decoderVoixStat(trame);
      if (s) this.dispatchEvent(new CustomEvent('voixstat', { detail: s }));
      return;
    }
    if (trame[0] === T_RELAIS) {
      this._vuTelephone = true;
      const e = trame[1];
      if (e === ETAT_RELAIS.ROVER_CONNECTE) {
        this.roverPresent = true;
        if (this._voulu) this._changerEtat('connecte', 'Rover joint par le téléphone');
      } else if (e === ETAT_RELAIS.ROVER_ABSENT) {
        this.roverPresent = false;
        if (this._voulu) this._changerEtat('reconnexion', 'Le téléphone a perdu le rover');
      } else if (e === ETAT_RELAIS.ARRET_SILENCE) {
        this.dispatchEvent(new CustomEvent('relais', { detail: { arret: true } }));
      }
      return;
    }
    this._vuTelephone = true;
    if (this.etat === 'connecte') this._recevoir(trame);
  }

  async deconnecter() {
    this._voulu = false;
    clearInterval(this._accueil);
    clearInterval(this._veille);
    clearInterval(this._relanceVideo);
    clearInterval(this._relanceAudio);
    this.sessionAudio?.fermer();
    this.sessionAudio = null;
    this.recepteur?.fermer();
    this.recepteur = null;
    this.session.fermer();
    this._changerEtat('deconnecte');
  }

  async _ecrire(trame) {
    if (!this.session.envoyer(trame)) throw new Error('pas de liaison avec le relais');
  }
}
