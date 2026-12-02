// relais-rtc.js — une liaison WebRTC (canal de données) entre le téléphone relais et le poste de contrôle, appairée à la
// main : l'offre et la réponse passent d'un appareil à l'autre sous forme de codes à copier (relais-code.js). Aucun serveur.
//
// Par défaut, le serveur STUN public de Google aide chaque appareil à connaître son adresse publique (il l'apprend) : c'est ce
// qui permet une liaison même quand le réseau local cache les adresses ou isole les appareils. L'option « réseau local
// seulement » le retire.
//
// Événements : « ouvert », « ferme », « trame » (detail : Uint8Array).

import { encoderCode, decoderCode } from './relais-code.js';

const STUN_PUBLIC = { urls: 'stun:stun.l.google.com:19302' };
const DELAI_CANDIDATS_MS = 3500;

/** Types de candidats ICE cités dans une description : { host: n, srflx: n, relay: n, mdns: n }. */
export function compterCandidats(sdp) {
  const c = { host: 0, srflx: 0, relay: 0, mdns: 0 };
  for (const l of String(sdp).split(/\r?\n/)) {
    if (!l.startsWith('a=candidate')) continue;
    const m = /typ (host|srflx|relay)/.exec(l);
    if (m) c[m[1]]++;
    if (/ [0-9a-f-]{36}\.local /.test(l)) c.mdns++;
  }
  return c;
}

/** « 1 local (adresse masquée), 1 public » : lisible par un humain. */
export function decrireCandidats(sdp) {
  const c = compterCandidats(sdp);
  const morceaux = [];
  if (c.host) morceaux.push(`${c.host} ${c.host > 1 ? 'locaux' : 'local'}${c.mdns ? ' (adresse masquée)' : ''}`);
  if (c.srflx) morceaux.push(`${c.srflx} public${c.srflx > 1 ? 's' : ''}`);
  if (c.relay) morceaux.push(`${c.relay} par relais`);
  return morceaux.join(', ') || 'aucun';
}

let autorisationReseau = null;

/**
 * Chrome cache l'adresse du réseau local (il met un nom « .local » à la place) tant que la page n'a pas la permission du
 * micro ou de la caméra. Or ces noms ne se résolvent pas sur beaucoup de Wi-Fi (multidiffusion bloquée) : téléphone et PC
 * ne se trouvent pas. On demande donc la permission du micro UNE fois, puis on coupe aussitôt le micro : rien n'est enregistré.
 * Renvoie 'accordee' | 'refusee' | 'indisponible'.
 */
export async function demasquerReseau() {
  if (autorisationReseau) return autorisationReseau;
  if (!navigator.mediaDevices?.getUserMedia) return (autorisationReseau = 'indisponible');
  try {
    const flux = await Promise.race([
      navigator.mediaDevices.getUserMedia({ audio: true }),
      new Promise((_, rejeter) => setTimeout(() => rejeter(new Error('délai')), 15000)),
    ]);
    flux.getTracks().forEach((p) => p.stop());
    autorisationReseau = 'accordee';
  } catch {
    autorisationReseau = 'refusee';
  }
  return autorisationReseau;
}

export class SessionRtc extends EventTarget {
  constructor({ internet = true } = {}) {
    super();
    this.internet = internet;
    this.pc = null;
    this.canal = null;
    this.ouvert = false;
    this.candidats = null;
  }

  _creer() {
    this.pc = new RTCPeerConnection({ iceServers: this.internet ? [STUN_PUBLIC] : [] });
    this.pc.onconnectionstatechange = () => {
      const e = this.pc?.connectionState;
      this._noter(`Connexion : ${e}`);
      if (e === 'failed' || e === 'closed' || e === 'disconnected') this._fermerCanal();
    };
    this.pc.oniceconnectionstatechange = () => this._noter(`Recherche d'un chemin entre les appareils : ${this.pc?.iceConnectionState}`);
    this.pc.onicecandidateerror = (ev) => {
      if (ev.errorCode >= 700 && ev.errorCode < 800) return; // serveur d'aide injoignable : sans gravité (le réseau local reste possible)
      this._noter(`Erreur de candidat ${ev.errorCode ?? ''} ${ev.errorText ?? ''}`.trim());
    };
  }

  _noter(texte) { this.dispatchEvent(new CustomEvent('journal', { detail: texte })); }

  /** Après la description du pair : résumé de ses candidats, et diagnostic si rien ne s'ouvre en 20 s. */
  _surveillerAppairage() {
    const distants = this.pc.remoteDescription?.sdp ?? '';
    this._noter(`Candidats du pair : ${decrireCandidats(distants)}. Les miens : ${decrireCandidats(this.pc.localDescription?.sdp ?? '')}.`);
    clearTimeout(this._diag);
    this._diag = setTimeout(() => {
      if (this.ouvert || !this.pc) return;
      const moi = compterCandidats(this.pc.localDescription?.sdp ?? '');
      const lui = compterCandidats(distants);
      let cause = 'Les appareils ne peuvent pas se parler directement : le Wi-Fi les isole probablement (réseau d\'entreprise ou d\'invités).';
      if ((moi.mdns && !moi.srflx) || (lui.mdns && !lui.srflx)) cause = 'Une adresse est masquée et sans adresse publique de secours : autorisez le micro sur les DEUX appareils et réessayez.';
      this._noter(`Aucune liaison après 20 s (état : ${this.pc.iceConnectionState}). ${cause}`);
    }, 20000);
  }

  _brancherCanal(canal) {
    canal.binaryType = 'arraybuffer';
    this.canal = canal;
    canal.onopen = () => { this.ouvert = true; this.dispatchEvent(new CustomEvent('ouvert')); };
    canal.onclose = () => this._fermerCanal();
    canal.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) this.dispatchEvent(new CustomEvent('trame', { detail: new Uint8Array(ev.data) }));
    };
  }

  _fermerCanal() {
    if (!this.ouvert && !this.canal) return;
    const etaitOuvert = this.ouvert;
    this.ouvert = false;
    if (etaitOuvert) this.dispatchEvent(new CustomEvent('ferme'));
  }

  async _attendreCandidats() {
    if (this.pc.iceGatheringState === 'complete') return;
    await new Promise((resolve) => {
      const fin = () => { clearTimeout(garde); this.pc.removeEventListener('icegatheringstatechange', verif); resolve(); };
      const verif = () => { if (this.pc.iceGatheringState === 'complete') fin(); };
      const garde = setTimeout(fin, DELAI_CANDIDATS_MS);
      this.pc.addEventListener('icegatheringstatechange', verif);
    });
  }

  /** Côté téléphone : crée l'offre et renvoie son code. */
  async proposer() {
    this.autorisation = await demasquerReseau();
    this._creer();
    this._brancherCanal(this.pc.createDataChannel('rover', { ordered: true }));
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await this._attendreCandidats();
    this.candidats = compterCandidats(this.pc.localDescription.sdp);
    return encoderCode(this.pc.localDescription);
  }

  /** Côté téléphone : la réponse du poste de contrôle est arrivée. */
  async accepterReponse(code) {
    const d = await decoderCode(code);
    if (d.type !== 'answer') throw new Error("C'est le code d'une offre : il faut le code de réponse du poste de contrôle");
    await this.pc.setRemoteDescription(d);
    this._surveillerAppairage();
  }

  /** Côté poste de contrôle : reçoit le code de l'offre, renvoie le code de la réponse. */
  async repondre(codeOffre) {
    const d = await decoderCode(codeOffre);
    if (d.type !== 'offer') throw new Error("C'est le code d'une réponse : il faut le code de l'offre, affiché sur le téléphone");
    this.autorisation = await demasquerReseau();
    this._creer();
    this.pc.ondatachannel = (ev) => this._brancherCanal(ev.channel);
    await this.pc.setRemoteDescription(d);
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await this._attendreCandidats();
    this.candidats = compterCandidats(this.pc.localDescription.sdp);
    this._surveillerAppairage();
    return encoderCode(this.pc.localDescription);
  }

  /** Envoie une trame ; false si le canal n'est pas ouvert. */
  envoyer(trame) {
    if (!this.ouvert || this.canal?.readyState !== 'open') return false;
    try { this.canal.send(trame); return true; } catch { return false; }
  }

  /** Octets en attente d'envoi (liaison lente) : sert à jeter la télémétrie périmée. */
  get enAttente() { return this.canal?.bufferedAmount ?? 0; }

  fermer() {
    const etaitOuvert = this.ouvert;
    this.ouvert = false;
    try { this.canal?.close(); } catch { /* déjà fermé */ }
    try { this.pc?.close(); } catch { /* déjà fermé */ }
    clearTimeout(this._diag);
    this.canal = null;
    this.pc = null;
    if (etaitOuvert) this.dispatchEvent(new CustomEvent('ferme'));
  }
}
