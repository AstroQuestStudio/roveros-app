// relais-video.js — le retour vidéo du téléphone vers le PC, par le même relais Internet que les commandes (relais-mqtt.js),
// mais sur une AUTRE connexion (sinon les images retarderaient les ordres de pilotage). Format : une image JPEG par message
// (grand côté 400 px, format réel de la caméra, ~8-12 Ko, jusqu'à 8 images/s), façon « MJPEG » : aucun codec vidéo, ça passe partout.
//
//   - l'émetteur (téléphone) ne capture que si le PC le demande (trame T_VIDEO) et n'envoie une image que quand la
//     précédente est partie (si la liaison ralentit, la cadence baisse toute seule : jamais d'arriéré) ;
//   - le récepteur (PC) affiche toujours la dernière image reçue.

import { SessionMqtt } from './relais-mqtt.js';
import { RELAIS_MQTT } from './mqtt-mini.js';

const COTE_LONG = 400; // le grand côté de l'image envoyée ; le petit suit le format réel de la caméra (portrait ou paysage)
const QUALITE = 0.5;
const INTERVALLE_MIN_MS = 125; // 8 images/s au plus
const EN_ATTENTE_MAX = 30 * 1024;
const FICTIVE = typeof location !== 'undefined' && /[?&]camerafictive=1\b/.test(location.search); // essai sans caméra : motif animé

/** Demande la permission de la caméra une fois (au lancement du relais, quand le téléphone est encore en main). */
export async function autoriserCamera() {
  if (FICTIVE) return 'fictive';
  if (!navigator.mediaDevices?.getUserMedia) return 'indisponible';
  try {
    const flux = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    flux.getTracks().forEach((p) => p.stop());
    return 'accordee';
  } catch (e) {
    return e?.name === 'NotAllowedError' ? 'refusee' : 'absente';
  }
}

export class EmetteurVideo extends EventTarget {
  /** @param {number} indiceRelais  le relais sur lequel le poste écoute la vidéo (un seul : les images ne sont pas dupliquées) */
  constructor(code, indiceRelais = 0) {
    super();
    this.code = code;
    this.indiceRelais = indiceRelais;
    this.session = new SessionMqtt({ role: 'telephone', flux: 'video', relais: [RELAIS_MQTT[indiceRelais] ?? RELAIS_MQTT[0]] });
    this.actif = false;
    this.envoyees = 0;
    this._flux = null;
    this._video = null;
    this._canvas = null;
    this._minuterie = null;
    this._demarre = false;
    this.cameras = [];
    this.indexCamera = -1; // -1 : caméra arrière par défaut
  }

  _noter(t) { this.dispatchEvent(new CustomEvent('journal', { detail: t })); }

  async demarrer() {
    if (this.actif) return;
    this.actif = true;
    if (!this._demarre) { this._demarre = true; await this.session.demarrer(this.code); }
    this._canvas = document.createElement('canvas');
    this._canvas.width = 400;
    this._canvas.height = 225;
    const ctx = this._canvas.getContext('2d');
    if (!FICTIVE) {
      try {
        await this._ouvrirCamera();
      } catch (e) {
        this.actif = false;
        this._noter(`Caméra indisponible (${e?.name ?? e}) : autorisez-la dans les réglages du site.`);
        return;
      }
    } else this._noter('Caméra fictive (essai).');
    const boucle = async () => {
      if (!this.actif) return;
      const t0 = performance.now();
      try {
        if (this.session.ouvert && this.session.enAttente < EN_ATTENTE_MAX) {
          if (FICTIVE) this._motif(ctx);
          else {
            // l'image garde le FORMAT RÉEL de la caméra (téléphone en portrait : image en portrait, pas étirée)
            const vw = this._video.videoWidth, vh = this._video.videoHeight;
            if (vw && vh) {
              const e = COTE_LONG / Math.max(vw, vh);
              const w = Math.round(vw * e), h = Math.round(vh * e);
              if (this._canvas.width !== w || this._canvas.height !== h) { this._canvas.width = w; this._canvas.height = h; }
            }
            ctx.drawImage(this._video, 0, 0, this._canvas.width, this._canvas.height);
          }
          const blob = await new Promise((r) => this._canvas.toBlob(r, 'image/jpeg', QUALITE));
          if (blob && this.actif && this.session.envoyer(new Uint8Array(await blob.arrayBuffer()))) this.envoyees++;
        }
      } catch { /* image perdue : la suivante arrive */ }
      this._minuterie = setTimeout(boucle, Math.max(10, INTERVALLE_MIN_MS - (performance.now() - t0)));
    };
    boucle();
  }

  /** Ouvre la caméra choisie (par défaut l'arrière) et annonce son nom. */
  async _ouvrirCamera() {
    this._flux?.getTracks().forEach((p) => p.stop());
    const base = { width: { ideal: 1280 }, height: { ideal: 720 } };
    const video = this.indexCamera >= 0 && this.cameras[this.indexCamera]
      ? { ...base, deviceId: { exact: this.cameras[this.indexCamera].deviceId } }
      : { ...base, facingMode: 'environment' };
    this._flux = await navigator.mediaDevices.getUserMedia({ video });
    if (!this._video) {
      this._video = document.createElement('video');
      this._video.muted = true;
      this._video.playsInline = true;
    }
    this._video.srcObject = this._flux;
    await this._video.play();
    const piste = this._flux.getVideoTracks()[0];
    const nom = piste?.label || 'caméra';
    const r = piste?.getSettings?.() ?? {};
    this._noter(`Caméra : ${nom} (${r.width ?? '?'}×${r.height ?? '?'}).`);
    this.dispatchEvent(new CustomEvent('info', { detail: `${nom} ${r.width ?? ''}×${r.height ?? ''}` }));
  }

  /** Passe à la caméra suivante (arrière principale, ultra grand-angle, téléobjectif, avant… selon le téléphone). */
  async suivante() {
    if (FICTIVE || !this.actif) return;
    try {
      this.cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      if (this.cameras.length < 2) { this._noter('Une seule caméra disponible sur ce navigateur.'); this.dispatchEvent(new CustomEvent('info', { detail: 'une seule caméra' })); return; }
      const actuelle = this._flux?.getVideoTracks()[0]?.getSettings?.().deviceId;
      const i = this.cameras.findIndex((c) => c.deviceId === actuelle);
      this.indexCamera = (i + 1) % this.cameras.length;
      await this._ouvrirCamera();
    } catch (e) { this._noter(`Changement de caméra impossible (${e?.name ?? e}).`); }
  }

  _motif(ctx) {
    const t = performance.now() / 1000;
    ctx.fillStyle = '#123';
    ctx.fillRect(0, 0, 400, 225);
    ctx.fillStyle = '#2dd4bf';
    ctx.fillRect(((t * 60) % 440) - 40, 60, 40, 60);
    ctx.fillStyle = '#fff';
    ctx.font = '16px monospace';
    ctx.fillText(`caméra fictive ${t.toFixed(1)} s`, 10, 24);
  }

  arreter() {
    this.actif = false;
    clearTimeout(this._minuterie);
    this._flux?.getTracks().forEach((p) => p.stop());
    this._flux = null;
    this._video = null;
  }

  fermer() {
    this.arreter();
    this.session.fermer();
    this._demarre = false;
  }
}

export class RecepteurVideo extends EventTarget {
  constructor(code, surImage, indiceRelais = 0) {
    super();
    this.code = code;
    this.surImage = surImage;
    this.indiceRelais = indiceRelais;
    this.session = new SessionMqtt({ role: 'poste', flux: 'video', relais: [RELAIS_MQTT[indiceRelais] ?? RELAIS_MQTT[0]] });
    this.recues = 0;
    this.derniere = 0;
    this.session.addEventListener('trame', (ev) => {
      const o = ev.detail;
      if (o.length < 4 || o[0] !== 0xff || o[1] !== 0xd8) return; // pas un JPEG
      this.recues++;
      this.derniere = performance.now();
      this.surImage(new Blob([o], { type: 'image/jpeg' }));
    });
  }

  async demarrer() { await this.session.demarrer(this.code); }

  fermer() { this.session.fermer(); }
}
