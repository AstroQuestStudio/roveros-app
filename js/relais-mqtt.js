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
import { fautJeterAudio } from './micro-pc.js';
import { empreinte, sujetsAudio, sujetsSecours, sujetsVideo } from './relais-liaison.js';

const FENETRE_DOUBLONS = 256;

/**
 * Délai avant la prochaine tentative de connexion à un relais : 0,6 s, 1,2 s, 2,4 s… jusqu'à 30 s, avec un peu de hasard.
 * Reconnecter chaque seconde sur un réseau qui bat de l'aile (changements de point d'accès, zones sans couverture) fait bannir
 * l'adresse par les relais publics : « impossible de se reconnecter » au bout de plusieurs changements.
 */
export function delaiReconnexion(echecs, aleatoire = Math.random()) {
  const base = Math.min(30000, 600 * 2 ** Math.min(Math.max(echecs, 0), 6));
  return Math.round(base * (0.7 + 0.6 * aleatoire));
}

/** Description lisible du réseau actuel (pour le journal) : « wifi », « 4g »… */
export function descriptionReseau() {
  const c = typeof navigator !== 'undefined' ? navigator.connection : null;
  if (!c) return typeof navigator !== 'undefined' && navigator.onLine === false ? 'hors ligne' : 'réseau inconnu';
  return [c.type, c.effectiveType].filter(Boolean).join(' ') || 'réseau';
}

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
    // Identifiant de CETTE session (hasard) : quand un côté se reconstruit ses numéros repartent de 0, et l'autre jetait alors tout
    // comme doublon pendant 10 à 20 s (« impossible de se reconnecter »). Un nouvel identifiant vide le filtre de doublons.
    this._epoque = Math.floor(Math.random() * 256);
    this._epoqueDistante = -1;
    this._vus = new Set();
    this._ordreVus = [];
    this._echecs = new Array(relais.length).fill(0);
    this._reveil = 0; // instant du dernier changement de réseau : les tentatives suivantes sont rapides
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
    const { emission, reception } = this.flux === 'video' ? sujetsVideo(hash, this.role)
      : this.flux === 'audio' ? sujetsAudio(hash, this.role)
        : sujetsSecours(hash, this.role);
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
    this._noter(`Réseau changé ou retrouvé (${descriptionReseau()}) : reconnexion aux relais…`);
    this._echecs.fill(0);
    this._reveil = performance.now();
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
      const debut = performance.now();
      const ok = await canal.ouvrir();
      if (!ok) { entree.ouvert = false; tombe(); }
      await fin;
      if (!this._voulu) return;
      // connexion restée plus de 30 s : le réseau était bon, on repart de zéro ; sinon l'attente s'allonge
      this._echecs[indice] = ok && performance.now() - debut > 30000 ? 0 : this._echecs[indice] + 1;
      const rapide = performance.now() - this._reveil < 4000;
      await new Promise((r) => setTimeout(r, rapide ? 300 : delaiReconnexion(this._echecs[indice] - 1)));
    }
  }

  _majEtat() {
    const ouvert = this.canaux.some((c) => c.ouvert);
    if (ouvert && !this.ouvert) { this.ouvert = true; this.dispatchEvent(new CustomEvent('ouvert')); }
    else if (!ouvert && this.ouvert) { this.ouvert = false; this.dispatchEvent(new CustomEvent('ferme')); }
  }

  _recevoir(octets, indice) {
    if (!this.avecSequence) { this.dispatchEvent(new CustomEvent('trame', { detail: octets })); return; }
    if (octets.length < 4) return;
    const epoque = octets[0];
    const seq = (octets[1] << 8) | octets[2];
    this.arrivees[indice]++;
    if (epoque !== this._epoqueDistante) { this._epoqueDistante = epoque; this._vus.clear(); this._ordreVus = []; }
    if (this._vus.has(seq)) return; // la même trame est déjà arrivée par un autre relais (plus rapide)
    this._vus.add(seq);
    this._ordreVus.push(seq);
    if (this._ordreVus.length > FENETRE_DOUBLONS) this._vus.delete(this._ordreVus.shift());
    this.dernierRelais = indice;
    this.dernierEnvoi = { seq, epoque, relais: indice };
    this.dispatchEvent(new CustomEvent('trame', { detail: octets.subarray(3) }));
  }

  /**
   * Le relais le plus adapté à la VIDÉO : un de ceux qui ont déjà livré des trames (les deux appareils y sont), dans l'ordre
   * HiveMQ, notre relais (VPS), Mosquitto, puis EMQX en dernier (mesuré : EMQX plafonne à ~10 messages/s par client, HiveMQ encaisse 3 Mbit/s).
   */
  relaisPourVideo() {
    for (const i of [0, 3, 2, 1]) if (i < this.relais.length && this.arrivees[i] > 0) return i;
    return 0;
  }

  /**
   * Le relais de la VOIX : notre relais (VPS3, indice 3) d'abord, puis HiveMQ, puis Mosquitto ; jamais EMQX (indice 1 : il plafonne
   * à ~10 messages/s par client, et la voix envoie 17 paquets/s sur 60 ms). Renvoie l'indice ; 0 si aucun relais n'a encore livré.
   */
  relaisPourAudio(exclu = null) {
    const ouverts = [3, 0, 2].filter((i) => i < this.relais.length && this.arrivees[i] > 0);
    // Un relais différent de celui de la vidéo : la voix ne fait pas la queue derrière les images sur le même serveur.
    return ouverts.find((i) => i !== exclu) ?? ouverts[0] ?? 0;
  }

  /** Envoie par tous les relais ouverts ; false si aucun n'est ouvert. */
  envoyer(trame) {
    let paquet = trame;
    if (this.avecSequence) {
      this._seq = (this._seq + 1) & 0xffff;
      paquet = new Uint8Array(trame.length + 3);
      paquet[0] = this._epoque;
      paquet[1] = this._seq >> 8;
      paquet[2] = this._seq & 0xff;
      paquet.set(trame, 3);
    }
    let ok = false;
    for (const c of this.canaux) if (c.ouvert && c.canal.envoyer(paquet)) ok = true;
    return ok;
  }

  get enAttente() { return Math.max(0, ...this.canaux.map((c) => (c.ouvert ? c.canal.enAttente : 0))); }

  /** Numéro de séquence du prochain message émis, et époque de cette session (journal des ordres de son). */
  get seqProchain() { return (this._seq + 1) & 0xffff; }
  get epoque() { return this._epoque; }

  /**
   * Envoi de la voix (double flux) : jamais empilé. Si plus de 300 ms d'audio attendent dans le socket, le paquet est jeté
   * (le retard ne grandit pas) ; l'envoi ne bloque jamais le fil principal. Renvoie false si jeté ou non envoyé.
   */
  envoyerAudio(trame, codec) {
    if (fautJeterAudio(this.enAttente, codec)) { this.jetes = (this.jetes || 0) + 1; return false; }
    return this.envoyer(trame);
  }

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
