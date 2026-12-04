// relais-liaison.js — la liaison téléphone ↔ PC « à deux voies » : WebRTC direct d'abord (le plus rapide), et, si le Wi-Fi
// isole les appareils (réseau d'entreprise, d'école), un RELAIS INTERNET de secours (MQTT public, en sortie seulement,
// voir mqtt-mini.js). Même interface que SessionRtc : le reste du relais ne voit pas la différence.
//
//   - 5 s après l'appairage sans liaison directe, le relais de secours se connecte (la liaison directe continue d'essayer) ;
//   - dès que la liaison directe s'ouvre AVANT le secours, elle l'emporte et le secours est fermé ;
//   - une fois en secours, on y reste (la liaison directe qui échoue plus tard ne coupe rien) ;
//   - les trames sont reçues des deux voies, envoyées par la voie active.
// Le sujet du relais est dérivé d'une empreinte de l'offre d'appairage : seuls les deux appareils appairés le connaissent
// (hors du réseau de rendez-vous public : ce n'est pas un secret fort, voir relais-signal.js).

import { SessionRtc } from './relais-rtc.js';
import { CanalMqtt } from './mqtt-mini.js';

const SECOURS_SEUL = typeof location !== 'undefined' && /[?&]secours=1\b/.test(location.search); // essai : force la voie de secours
const DELAI_SECOURS_MS = 5000;

/** Empreinte SHA-256 (hexadécimal, 24 caractères) d'un texte. */
export async function empreinte(texte) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texte));
  return [...new Uint8Array(h)].slice(0, 12).map((o) => o.toString(16).padStart(2, '0')).join('');
}

/** Sujets de la voie de secours : { emission, reception } selon le rôle ('telephone' ou 'poste'). */
export function sujetsSecours(hash, role) {
  const base = `roveros/v2/${hash}`;
  return role === 'telephone' ? { emission: `${base}/tel`, reception: `${base}/pc` } : { emission: `${base}/pc`, reception: `${base}/tel` };
}

/** Sujets du retour vidéo (connexion séparée de celle des commandes) : le téléphone publie « video », le poste l'écoute. */
export function sujetsVideo(hash, role) {
  const base = `roveros/v2/${hash}`;
  return role === 'telephone' ? { emission: `${base}/video`, reception: `${base}/videoctl` } : { emission: `${base}/videoctl`, reception: `${base}/video` };
}

/**
 * Sujets de la voie audio (une seule connexion pour les deux sens) : le poste émet « audio » (sa voix) et écoute « audio-tel »
 * (le micro du téléphone) ; le téléphone fait l'inverse.
 */
export function sujetsAudio(hash, role) {
  const base = `roveros/v2/${hash}`;
  return role === 'telephone' ? { emission: `${base}/audio-tel`, reception: `${base}/audio` } : { emission: `${base}/audio`, reception: `${base}/audio-tel` };
}

export class SessionDouble extends SessionRtc {
  constructor({ role = 'telephone', internet = true, secoursSeul = SECOURS_SEUL } = {}) {
    super({ internet });
    this.role = role;
    this.secoursSeul = secoursSeul;
    this.codeOffre = null;
    this.mqtt = null;
    this.mode = null; // 'direct' | 'secours'
    this._tSecours = null;
  }

  async proposer() {
    const code = await super.proposer();
    this.codeOffre = code;
    return code;
  }

  async repondre(codeOffre) {
    this.codeOffre = codeOffre;
    return super.repondre(codeOffre);
  }

  _surveillerAppairage() {
    super._surveillerAppairage();
    clearTimeout(this._tSecours);
    this._tSecours = setTimeout(() => this._demarrerSecours(), this.secoursSeul ? 0 : DELAI_SECOURS_MS);
  }

  _brancherCanal(canal) {
    super._brancherCanal(canal);
    const ouvrirDirect = canal.onopen;
    canal.onopen = () => {
      if (this.secoursSeul || this.mode === 'secours') { this._noter('Liaison directe possible, mais le relais de secours est déjà en service.'); return; }
      this.mode = 'direct';
      clearTimeout(this._tSecours);
      this.mqtt?.fermer();
      this._noter('Liaison directe établie (Wi-Fi).');
      ouvrirDirect();
    };
  }

  _fermerCanal() {
    if (this.mode === 'secours') return; // la liaison directe qui échoue ne coupe pas le secours
    super._fermerCanal();
  }

  async _demarrerSecours() {
    if (this.ouvert || !this.codeOffre) return;
    const { emission, reception } = sujetsSecours(await empreinte(this.codeOffre), this.role);
    if (this.ouvert) return;
    this._noter('Pas de liaison directe : passage par le relais Internet de secours…');
    this.mqtt = new CanalMqtt({ sujetEmission: emission, sujetReception: reception });
    this.mqtt.addEventListener('journal', (ev) => this._noter(ev.detail));
    this.mqtt.addEventListener('trame', (ev) => this.dispatchEvent(new CustomEvent('trame', { detail: ev.detail })));
    this.mqtt.addEventListener('ouvert', (ev) => {
      if (this.ouvert) { this.mqtt.fermer(); return; }
      this.mode = 'secours';
      this.ouvert = true;
      this._noter(`Liaison par le relais Internet de secours (${ev.detail.relais}) : un peu plus lente que la liaison directe.`);
      this.dispatchEvent(new CustomEvent('ouvert'));
    });
    this.mqtt.addEventListener('ferme', () => {
      if (this.mode !== 'secours' || !this.ouvert) return;
      this.ouvert = false;
      this.dispatchEvent(new CustomEvent('ferme'));
    });
    this.mqtt.ouvrir();
  }

  envoyer(trame) {
    if (this.mode === 'secours') return this.mqtt?.envoyer(trame) ?? false;
    return super.envoyer(trame);
  }

  get enAttente() { return this.mode === 'secours' ? (this.mqtt?.enAttente ?? 0) : super.enAttente; }

  fermer() {
    clearTimeout(this._tSecours);
    this.mqtt?.fermer();
    this.mqtt = null;
    super.fermer();
    this.mode = null;
  }
}
