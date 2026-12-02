// relais-mqtt.js — la liaison téléphone ↔ PC par des relais MQTT publics, SANS appairage : chaque appareil se connecte EN SORTIE
// aux relais (HiveMQ, EMQX et Mosquitto, TOUS EN MÊME TEMPS) et s'échangent les trames sur un sujet dérivé du code (0001 par
// défaut). Marche partout où Internet marche, y compris sur un Wi-Fi d'école qui isole les appareils.
//
// Pourquoi tous à la fois : si chaque appareil prenait « le premier qui répond », l'un pouvait tomber sur HiveMQ et l'autre sur
// EMQX (un relais lent un jour) et ils ne se voyaient jamais. Là : on envoie chaque trame par TOUS les relais ouverts, on garde
// la PREMIÈRE copie arrivée (numéro de séquence, les doublons sont jetés) : donc le relais le plus rapide gagne, et la liaison
// tient tant qu'un seul relais marche.
//
// Pas un secret fort : qui connaît le code et ce principe peut se joindre. C'est voulu (simplicité d'abord).
//
// Interface : « ouvert » (au moins un relais joint), « ferme » (plus aucun), « trame », « journal » ; envoyer(), fermer().

import { CanalMqtt, RELAIS_MQTT } from './mqtt-mini.js';
import { empreinte, sujetsSecours, sujetsVideo } from './relais-liaison.js';

const FENETRE_DOUBLONS = 256;

export class SessionMqtt extends EventTarget {
  /**
   * @param {object} o
   * @param {string} o.role  'telephone' | 'poste'
   * @param {string} o.flux  'controle' (tous les relais, avec séquence) | 'video' (UN seul relais, sans séquence)
   * @param {string[]} [o.relais]  relais à utiliser (par défaut tous ; la vidéo en prend un seul)
   */
  constructor({ role = 'telephone', flux = 'controle', relais = RELAIS_MQTT } = {}) {
    super();
    this.role = role;
    this.flux = flux;
    this.relais = relais;
    this.ouvert = false;
    this.canaux = []; // { url, canal, ouvert }
    this._voulu = false;
    this._code = null;
    this._seq = 0;
    this._vus = new Set();
    this._ordreVus = [];
    this.dernierRelais = 0; // indice du relais qui a livré la dernière trame (sert à choisir le relais de la vidéo)
    this.arrivees = new Array(relais.length).fill(0);
  }

  _noter(t) { this.dispatchEvent(new CustomEvent('journal', { detail: t })); }

  get avecSequence() { return this.flux === 'controle'; }

  /** Se connecte aux relais pour ce code et le reste (reconnexion automatique) jusqu'à fermer(). */
  async demarrer(code) {
    this._voulu = true;
    this._code = String(code);
    const hash = await empreinte(`code:${this._code}`);
    const { emission, reception } = this.flux === 'video' ? sujetsVideo(hash, this.role) : sujetsSecours(hash, this.role);
    this._sujets = { emission, reception };
    this.relais.forEach((url, i) => this._tenir(url, i));
    // Le réseau revient (changement de Wi-Fi, passage au réseau mobile) ou l'application revient au premier plan : on ne
    // attend pas la détection du silence, on refait toutes les connexions tout de suite.
    this._surReseau = () => this.reconnecter();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this._surReseau);
      navigator.connection?.addEventListener?.('change', this._surReseau);
      this._surVisible = () => { if (!document.hidden) this.reconnecter(); };
      document.addEventListener('visibilitychange', this._surVisible);
    }
  }

  /** Coupe toutes les connexions : la boucle de chaque relais les rétablit aussitôt. */
  reconnecter() {
    if (!this._voulu) return;
    this._noter('Réseau changé ou retrouvé : reconnexion aux relais…');
    for (const c of this.canaux) c.canal.fermer();
  }

  /** Garde la connexion à UN relais : la rétablit si elle tombe. */
  async _tenir(url, indice) {
    const hote = new URL(url).host;
    while (this._voulu) {
      const canal = new CanalMqtt({ sujetEmission: this._sujets.emission, sujetReception: this._sujets.reception, relais: [url] });
      const entree = { url, indice, canal, ouvert: false };
      this.canaux = this.canaux.filter((c) => c.indice !== indice).concat(entree);
      let tombe = null;
      const fin = new Promise((resolve) => { tombe = resolve; });
      canal.addEventListener('ouvert', () => {
        entree.ouvert = true;
        this._noter(`Relais ${hote} connecté.`);
        this._majEtat();
      });
      canal.addEventListener('trame', (ev) => this._recevoir(ev.detail, indice));
      canal.addEventListener('ferme', () => { entree.ouvert = false; this._majEtat(); tombe(); });
      const ok = await canal.ouvrir();
      if (!ok) { entree.ouvert = false; tombe(); }
      await fin;
      if (!this._voulu) return;
      await new Promise((r) => setTimeout(r, ok ? 800 : 4000));
    }
  }

  _majEtat() {
    const ouvert = this.canaux.some((c) => c.ouvert);
    if (ouvert && !this.ouvert) { this.ouvert = true; this.dispatchEvent(new CustomEvent('ouvert')); }
    else if (!ouvert && this.ouvert) { this.ouvert = false; this.dispatchEvent(new CustomEvent('ferme')); }
  }

  _recevoir(octets, indice) {
    if (!this.avecSequence) { this.dispatchEvent(new CustomEvent('trame', { detail: octets })); return; }
    if (octets.length < 3) return;
    const seq = (octets[0] << 8) | octets[1];
    this.arrivees[indice]++;
    if (this._vus.has(seq)) return; // la même trame est déjà arrivée par un autre relais (plus rapide)
    this._vus.add(seq);
    this._ordreVus.push(seq);
    if (this._ordreVus.length > FENETRE_DOUBLONS) this._vus.delete(this._ordreVus.shift());
    this.dernierRelais = indice;
    this.dispatchEvent(new CustomEvent('trame', { detail: octets.subarray(2) }));
  }

  /**
   * Le relais le plus adapté à la VIDÉO : un de ceux qui ont déjà livré des trames (les deux appareils y sont), dans l'ordre
   * HiveMQ, Mosquitto, puis EMQX en dernier (mesuré : EMQX plafonne à ~10 messages/s par client, HiveMQ encaisse 3 Mbit/s).
   */
  relaisPourVideo() {
    for (const i of [0, 2, 1]) if (i < this.relais.length && this.arrivees[i] > 0) return i;
    return 0;
  }

  /** Envoie par tous les relais ouverts ; false si aucun n'est ouvert. */
  envoyer(trame) {
    let paquet = trame;
    if (this.avecSequence) {
      this._seq = (this._seq + 1) & 0xffff;
      paquet = new Uint8Array(trame.length + 2);
      paquet[0] = this._seq >> 8;
      paquet[1] = this._seq & 0xff;
      paquet.set(trame, 2);
    }
    let ok = false;
    for (const c of this.canaux) if (c.ouvert && c.canal.envoyer(paquet)) ok = true;
    return ok;
  }

  get enAttente() { return Math.max(0, ...this.canaux.map((c) => (c.ouvert ? c.canal.enAttente : 0))); }

  fermer() {
    this._voulu = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this._surReseau);
      navigator.connection?.removeEventListener?.('change', this._surReseau);
      document.removeEventListener('visibilitychange', this._surVisible);
    }
    const etait = this.ouvert;
    this.ouvert = false;
    for (const c of this.canaux) c.canal.fermer();
    this.canaux = [];
    if (etait) this.dispatchEvent(new CustomEvent('ferme'));
  }
}
