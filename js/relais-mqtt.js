// relais-mqtt.js — la liaison téléphone ↔ PC par un relais MQTT public, SANS appairage : les deux appareils se connectent
// EN SORTIE au relais (HiveMQ, EMQX ou Mosquitto : le premier qui répond) et s'échangent les trames sur un sujet dérivé
// du code (0001 par défaut). Marche partout où Internet marche, y compris sur un Wi-Fi d'école qui isole les appareils.
// Pas un secret fort : qui connaît le code et ce principe peut se joindre. C'est voulu (simplicité d'abord).
//
// Même interface que SessionRtc pour le reste du relais : « ouvert », « ferme », « trame », « journal » ; envoyer(), fermer().
// Si la connexion au relais tombe, elle est rétablie toute seule (« ferme » puis « ouvert »).

import { CanalMqtt } from './mqtt-mini.js';
import { empreinte, sujetsSecours, sujetsVideo } from './relais-liaison.js';

export class SessionMqtt extends EventTarget {
  constructor({ role = 'telephone', flux = 'controle' } = {}) {
    super();
    this.role = role;
    this.flux = flux;
    this.ouvert = false;
    this.canal = null;
    this._voulu = false;
    this._code = null;
  }

  _noter(t) { this.dispatchEvent(new CustomEvent('journal', { detail: t })); }

  /** Se connecte au relais pour ce code et le reste (reconnexion automatique) jusqu'à fermer(). */
  async demarrer(code) {
    this._voulu = true;
    this._code = String(code);
    const hash = await empreinte(`code:${this._code}`);
    const { emission, reception } = this.flux === 'video' ? sujetsVideo(hash, this.role) : sujetsSecours(hash, this.role);
    this._sujets = { emission, reception };
    this._connecter();
  }

  async _connecter() {
    while (this._voulu) {
      const canal = new CanalMqtt({ sujetEmission: this._sujets.emission, sujetReception: this._sujets.reception });
      this.canal = canal;
      canal.addEventListener('journal', (ev) => this._noter(ev.detail));
      canal.addEventListener('trame', (ev) => this.dispatchEvent(new CustomEvent('trame', { detail: ev.detail })));
      let tombe = null;
      const fin = new Promise((resolve) => { tombe = resolve; });
      canal.addEventListener('ouvert', (ev) => {
        this.ouvert = true;
        this._noter(`Connecté au relais Internet (${ev.detail.relais}).`);
        this.dispatchEvent(new CustomEvent('ouvert'));
      });
      canal.addEventListener('ferme', () => {
        if (this.ouvert) { this.ouvert = false; this.dispatchEvent(new CustomEvent('ferme')); }
        tombe();
      });
      const ok = await canal.ouvrir();
      if (!ok) { this._noter('Relais Internet injoignable, nouvel essai dans 3 s…'); tombe(); }
      await fin;
      if (!this._voulu) return;
      await new Promise((r) => setTimeout(r, ok ? 800 : 3000));
    }
  }

  envoyer(trame) { return this.canal?.envoyer(trame) ?? false; }

  get enAttente() { return this.canal?.enAttente ?? 0; }

  fermer() {
    this._voulu = false;
    const etait = this.ouvert;
    this.ouvert = false;
    this.canal?.fermer();
    this.canal = null;
    if (etait) this.dispatchEvent(new CustomEvent('ferme'));
  }
}
