// transport-relais.js — côté POSTE DE CONTRÔLE (PC) : le rover est joint par le téléphone relais (Wi-Fi), pas en direct.
// Même interface que les autres transports : l'application ne voit pas la différence (clavier, carte, journal…).
//
// L'état « connecté » demande DEUX choses : le canal avec le téléphone est ouvert ET le téléphone est connecté au rover
// (trame de service du relais, relais-regles.js).

import { Transport } from './transport.js';
import { SessionDouble } from './relais-liaison.js';
import { publier, ecouter, choisirOffre, emballerReponse } from './relais-signal.js';
import { T_RELAIS, T_HELLO, ETAT_RELAIS } from './relais-regles.js';

export class TransportRelais extends Transport {
  constructor({ internet = true } = {}) {
    super('relais');
    this.session = new SessionDouble({ role: 'poste', internet });
    this._vuTelephone = false;
    this._accueil = null;
    this.roverPresent = false;
    this._voulu = false;
    this.session.addEventListener('ouvert', () => {
      if (!this._voulu) return;
      this._arretEcoute?.();
      this._changerEtat('connexion', 'Liaison avec le téléphone établie, en attente du rover…');
      this._direBonjour();
    });
    this.session.addEventListener('ferme', () => {
      this.roverPresent = false;
      if (this._voulu) { this._voulu = false; this._changerEtat('deconnecte', 'Le téléphone relais a coupé la liaison'); }
    });
    this.session.addEventListener('trame', (ev) => this._depuisTelephone(ev.detail));
    this.session.addEventListener('journal', (ev) => { if (this._voulu && this.etat !== 'connecte') this._changerEtat('connexion', ev.detail); });
  }

  /** Reçoit le code d'offre du téléphone ; renvoie le code de réponse à lui donner. */
  async preparer(codeOffre) {
    return this.session.repondre(codeOffre);
  }

  get candidats() { return this.session.candidats; }

  /** Dit « je suis là » au téléphone jusqu'à ce qu'il réponde (par le relais de secours, il n'a pas pu nous entendre arriver). */
  _direBonjour() {
    clearInterval(this._accueil);
    let n = 0;
    this._accueil = setInterval(() => {
      if (this._vuTelephone || !this._voulu || ++n > 60) { clearInterval(this._accueil); return; }
      this.session.envoyer(Uint8Array.of(T_HELLO));
    }, 1000);
    this.session.envoyer(Uint8Array.of(T_HELLO));
  }

  /**
   * Prise de contact par CODE COURT : écoute le sujet du code, répond à la dernière offre récente du téléphone, puis
   * attend que le canal s'ouvre. Si la liaison n'aboutit pas en 30 s, on passe à l'offre suivante.
   */
  async rejoindre(code) {
    this._voulu = true;
    this._changerEtat('connexion', `Code ${code} : en attente du téléphone…`);
    const vus = [];
    const deja = new Set();
    let occupe = false;
    let minuterie = null;
    const essayer = async () => {
      minuterie = null;
      const offre = choisirOffre(vus, { deja });
      if (!offre || occupe || !this._voulu) return;
      occupe = true;
      deja.add(offre.message);
      try {
        this._changerEtat('connexion', 'Téléphone trouvé, appairage…');
        const reponse = await this.preparer(offre.message);
        await publier(code, emballerReponse(offre.message, reponse));
        setTimeout(() => {
          if (this._voulu && !this.session.ouvert) { occupe = false; this._changerEtat('connexion', `Code ${code} : l'appairage n'a pas abouti, nouvel essai…`); this._reessayer?.(); }
        }, 30000);
      } catch (e) {
        occupe = false;
        this._changerEtat('connexion', `Appairage impossible : ${e.message}`);
      }
    };
    this._reessayer = () => { if (!minuterie) minuterie = setTimeout(essayer, 300); };
    this._arretEcoute = ecouter(code, {
      depuis: '2m',
      surMessage: (m) => { vus.push(m); this._reessayer(); },
      surErreur: (e) => this._changerEtat('connexion', `Relais de rendez-vous injoignable (${e?.message ?? e}), nouvelle tentative…`),
    });
    setTimeout(() => {
      if (this._voulu && !this.session.ouvert) { this._arretEcoute?.(); this._voulu = false; this._changerEtat('erreur', `Aucun téléphone n'a répondu au code ${code} en 3 minutes`); }
    }, 180000);
  }

  async connecter() {
    this._voulu = true;
    this._changerEtat('connexion', 'Appairage : en attente du téléphone…');
    if (this.session.ouvert) this._changerEtat('connexion', 'Liaison avec le téléphone établie, en attente du rover…');
  }

  _depuisTelephone(trame) {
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
    if (this.etat === 'connecte') this._recevoir(trame);
  }

  async deconnecter() {
    this._voulu = false;
    clearInterval(this._accueil);
    this._arretEcoute?.();
    this.session.fermer();
    this._changerEtat('deconnecte');
  }

  async _ecrire(trame) {
    if (!this.session.envoyer(trame)) throw new Error('pas de liaison avec le téléphone');
  }
}
