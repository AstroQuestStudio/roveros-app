// relais.js — côté TÉLÉPHONE (posé sur le rover) : il garde la liaison Bluetooth avec le rover et la prolonge par le Wi-Fi
// vers un poste de contrôle (PC). Il ne fait que transmettre, avec trois sécurités :
//   1. le poste n'a pas le droit à tout (pas de mise à jour du firmware, ni de redémarrage…) : voir relais-regles.js ;
//   2. si le poste se tait alors qu'une consigne de marche est en cours (350 ms), le téléphone arrête le rover ;
//   3. si la liaison avec le poste se coupe, le téléphone arrête le rover (3 STOP).
// Un seul poste à la fois : la session est celle d'un code d'appairage précis.

import { SessionDouble } from './relais-liaison.js';
import { publier, ecouter, reponseA } from './relais-signal.js';
import { autoriserVersRover, VeilleurSilence, T_RELAIS, T_HELLO, ETAT_RELAIS } from './relais-regles.js';
import { encoderStop, T } from './protocole.js';

const TAILLE_MAX_EN_ATTENTE = 48 * 1024; // au-delà, on jette la télémétrie (la liaison Wi-Fi ne suit pas)

export class Relais extends EventTarget {
  /** @param {() => import('./transport.js').Transport | null} fournirTransport  le transport du rover à relayer */
  constructor(fournirTransport, { internet = true, horloge = () => performance.now() } = {}) {
    super();
    this.fournir = fournirTransport;
    this.horloge = horloge;
    this.session = new SessionDouble({ role: 'telephone', internet });
    this.veilleur = new VeilleurSilence(350);
    this.etat = 'prepare'; // prepare -> attente -> actif -> arrete
    this.refusees = 0;
    this.dernierRefus = '';
    this.recues = 0;
    this.transmises = 0;
    this._minuterie = null;
    this._ecouteTrame = null;
    this._ecouteEtat = null;
    this._transport = null;
  }

  /** Crée le code d'offre à montrer au poste de contrôle. */
  async proposer() {
    const code = await this.session.proposer();
    this.etat = 'attente';
    this.session.addEventListener('ouvert', () => this._ouvrir());
    this.session.addEventListener('journal', (ev) => this._signaler(ev.detail));
    this.session.addEventListener('ferme', () => this._fermer('Le poste de contrôle a coupé la liaison'));
    this.session.addEventListener('trame', (ev) => this._depuisPoste(ev.detail));
    this._signaler();
    return code;
  }

  /**
   * Prise de contact par CODE COURT : publie l'offre sur le sujet du code et attend la réponse du PC (relais-signal.js).
   * L'offre est republiée toutes les 50 s tant que personne n'a répondu ; au bout de 10 min l'attente s'arrête.
   */
  async annoncer(code) {
    this._signaler('Autorisation du réseau local (micro : accepter si le téléphone le demande)…');
    const offre = await this.proposer();
    const aut = { accordee: 'accordée', refusee: 'refusée (adresse masquée : le Wi-Fi peut bloquer)', indisponible: 'indisponible' }[this.session.autorisation];
    this._signaler(`Code d'appairage créé (autorisation réseau ${aut}).`);
    let id;
    try {
      id = await publier(code, offre);
    } catch (e) {
      this._signaler(`Relais de rendez-vous injoignable : ${e.message}. Le réseau bloque peut-être ntfy.sh ; utilisez « Dépannage ».`);
      throw e;
    }
    this._signaler(`Offre publiée sur le relais de rendez-vous (code ${code}). En attente du PC…`);
    let repondu = false;
    this._arretEcoute = ecouter(code, {
      depuis: id ?? '30s',
      surMessage: (m) => {
        const reponse = reponseA(offre, m.message);
        if (repondu || this.etat !== 'attente' || !reponse || m.ageS > 90) return;
        repondu = true;
        this.accepterReponse(reponse).then(() => this._signaler('Réponse reçue, connexion avec le PC…'))
          .catch((e) => { repondu = false; this._signaler(`Réponse inutilisable : ${e.message}`); });
      },
      surErreur: (e) => this._signaler(`Écoute du relais de rendez-vous interrompue (${e?.message ?? e}), nouvelle tentative…`),
    });
    this._republier = setInterval(() => {
      if (this.etat === 'attente') publier(code, offre).catch(() => {});
      else { clearInterval(this._republier); this._republier = null; }
    }, 50000);
    this._delaiAttente = setTimeout(() => { if (this.etat === 'attente') this._fermer("Personne n'a répondu en 10 minutes : relais arrêté"); }, 10 * 60 * 1000);
    return offre;
  }

  _finAnnonce() {
    this._arretEcoute?.();
    this._arretEcoute = null;
    clearInterval(this._republier);
    clearTimeout(this._delaiAttente);
    this._republier = null;
  }

  async accepterReponse(code) { await this.session.accepterReponse(code); }

  _transportRover() { return this.fournir(); }

  _ouvrir() {
    this._transport = this._transportRover();
    this.etat = 'actif';
    this._finAnnonce();
    this.veilleur = new VeilleurSilence(350);
    if (this._transport) {
      this._ecouteTrame = (ev) => this._versPoste(ev.detail);
      this._ecouteEtat = () => this._direEtatRover();
      this._transport.addEventListener('trame', this._ecouteTrame);
      this._transport.addEventListener('etat', this._ecouteEtat);
    }
    this._direEtatRover();
    this._minuterie = setInterval(() => this._surveiller(), 100);
    this._signaler();
  }

  _direEtatRover() {
    const ok = !!this._transport?.connecte;
    this.session.envoyer(Uint8Array.of(T_RELAIS, ok ? ETAT_RELAIS.ROVER_CONNECTE : ETAT_RELAIS.ROVER_ABSENT));
    if (!ok) this.veilleur = new VeilleurSilence(350);
  }

  _depuisPoste(trame) {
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

  _versPoste(trame) {
    if (this.session.enAttente > TAILLE_MAX_EN_ATTENTE && trame[0] !== T.TEXTE_ROVER) return; // liaison saturée : pas d'arriéré
    this.session.envoyer(trame);
  }

  _surveiller() {
    if (this.veilleur.verifier(this.horloge())) {
      this._arreterRover(1);
      this.session.envoyer(Uint8Array.of(T_RELAIS, ETAT_RELAIS.ARRET_SILENCE));
      this._signaler("Le poste de contrôle ne répond plus : le rover est arrêté.");
    }
  }

  _arreterRover(n = 3) {
    const t = this._transport;
    if (!t?.connecte) return;
    for (let i = 0; i < n; i++) t.envoyer(encoderStop());
  }

  _fermer(message) {
    if (this.etat === 'arrete') return;
    this._arreterRover(3);
    this._nettoyer();
    this.etat = 'arrete';
    this._signaler(message);
  }

  _nettoyer() {
    this._finAnnonce();
    clearInterval(this._minuterie);
    this._minuterie = null;
    if (this._transport) {
      if (this._ecouteTrame) this._transport.removeEventListener('trame', this._ecouteTrame);
      if (this._ecouteEtat) this._transport.removeEventListener('etat', this._ecouteEtat);
    }
    this._ecouteTrame = this._ecouteEtat = null;
  }

  /** L'utilisateur arrête le relais. */
  arreter() {
    this._fermer('Relais arrêté');
    this.session.fermer();
  }

  _signaler(message = '') {
    this.dispatchEvent(new CustomEvent('etat', { detail: { etat: this.etat, message, refusees: this.refusees, dernierRefus: this.dernierRefus, recues: this.recues, candidats: this.session.candidats } }));
  }
}
