// relais-video.js — le retour vidéo du téléphone vers le PC, par le même relais Internet que les commandes (relais-mqtt.js),
// mais sur une AUTRE connexion (sinon les images retarderaient les ordres de pilotage). Format : une image JPEG par message
// (320 × 180, ~5-9 Ko, jusqu'à 8 images/s), façon « MJPEG » : aucun codec vidéo, ça passe partout.
//
//   - l'émetteur (téléphone) ne capture que si le PC le demande (trame T_VIDEO) et n'envoie une image que quand la
//     précédente est partie (si la liaison ralentit, la cadence baisse toute seule : jamais d'arriéré) ;
//   - le récepteur (PC) affiche toujours la dernière image reçue.

import { SessionMqtt } from './relais-mqtt.js';

const LARGEUR = 320;
const HAUTEUR = 180;
const QUALITE = 0.55;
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
  constructor(code) {
    super();
    this.code = code;
    this.session = new SessionMqtt({ role: 'telephone', flux: 'video' });
    this.actif = false;
    this.envoyees = 0;
    this._flux = null;
    this._video = null;
    this._canvas = null;
    this._minuterie = null;
    this._demarre = false;
  }

  _noter(t) { this.dispatchEvent(new CustomEvent('journal', { detail: t })); }

  async demarrer() {
    if (this.actif) return;
    this.actif = true;
    if (!this._demarre) { this._demarre = true; await this.session.demarrer(this.code); }
    this._canvas = document.createElement('canvas');
    this._canvas.width = LARGEUR;
    this._canvas.height = HAUTEUR;
    const ctx = this._canvas.getContext('2d');
    if (!FICTIVE) {
      try {
        this._flux = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 360 } } });
        this._video = document.createElement('video');
        this._video.muted = true;
        this._video.playsInline = true;
        this._video.srcObject = this._flux;
        await this._video.play();
        this._noter('Caméra du téléphone démarrée.');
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
          else ctx.drawImage(this._video, 0, 0, LARGEUR, HAUTEUR);
          const blob = await new Promise((r) => this._canvas.toBlob(r, 'image/jpeg', QUALITE));
          if (blob && this.actif && this.session.envoyer(new Uint8Array(await blob.arrayBuffer()))) this.envoyees++;
        }
      } catch { /* image perdue : la suivante arrive */ }
      this._minuterie = setTimeout(boucle, Math.max(10, INTERVALLE_MIN_MS - (performance.now() - t0)));
    };
    boucle();
  }

  _motif(ctx) {
    const t = performance.now() / 1000;
    ctx.fillStyle = '#123';
    ctx.fillRect(0, 0, LARGEUR, HAUTEUR);
    ctx.fillStyle = '#2dd4bf';
    ctx.fillRect(((t * 60) % (LARGEUR + 40)) - 40, 60, 40, 60);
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
  constructor(code, surImage) {
    super();
    this.code = code;
    this.surImage = surImage;
    this.session = new SessionMqtt({ role: 'poste', flux: 'video' });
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
