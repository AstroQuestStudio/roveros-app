// relais.js — côté TÉLÉPHONE (posé sur le rover) : il garde la liaison Bluetooth avec le rover et la prolonge par Internet
// vers un poste de contrôle (PC), par un relais MQTT public et un code (relais-mqtt.js). Il ne fait que transmettre :
//   1. le poste n'a pas le droit à tout (pas de mise à jour du firmware, ni de redémarrage…) : voir relais-regles.js ;
//   2. si le poste se tait alors qu'une consigne de marche est en cours (500 ms), le téléphone arrête le rover ;
//   3. si la liaison avec le relais se coupe, le téléphone arrête le rover (3 STOP) et se reconnecte.

import { SessionMqtt } from './relais-mqtt.js';
import { autoriserVersRover, VeilleurSilence, T_RELAIS, T_HELLO, T_VIDEO, T_VIDEO_INFO, T_SUIVI, SUIVI, decoderDistanceSuivi, ETAT_RELAIS, decoderZoom, decoderExposition, decoderTaille } from './relais-regles.js';
import { EmetteurVideo } from './relais-video.js';
import { encoderStop, T } from './protocole.js';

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
  }

  /** Se connecte au relais avec ce code et attend le PC. */
  async demarrer(code) {
    this.code = String(code);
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
      this._signaler('Le PC ne répond plus depuis 8 s : reconnexion, en attente…');
      this.session.reconnecter();
    }
    if (this.veilleur.verifier(this.horloge())) {
      this._arreterRover(1);
      this.session.envoyer(Uint8Array.of(T_RELAIS, ETAT_RELAIS.ARRET_SILENCE));
      this._signaler('Le PC ne répond plus : le rover est arrêté.');
    }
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
