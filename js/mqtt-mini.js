// mqtt-mini.js — un client MQTT 3.1.1 minimal sur WebSocket (QoS 0 seulement), sans dépendance.
// Sert de VOIE DE SECOURS du relais : quand le Wi-Fi isole le téléphone et le PC (liaison directe WebRTC impossible),
// les deux se connectent EN SORTIE à un relais MQTT public et s'échangent les trames du rover par un sujet secret.
// Les paquets sont ceux de la norme MQTT : CONNECT, CONNACK, SUBSCRIBE, SUBACK, PUBLISH (QoS 0), PINGREQ, PINGRESP.

/** Relais publics essayés dans l'ordre (wss, sortie seule). */
export const RELAIS_MQTT = [
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081/',
  // Relais PERSONNEL (serveur AstroQuest, Mosquitto derrière Caddy) : pas de limite de débit ni de bannissement des relais publics
  'wss://46-224-170-108.sslip.io/mqtt',
];

const T = { CONNECT: 1, CONNACK: 2, PUBLISH: 3, SUBSCRIBE: 8, SUBACK: 9, PINGREQ: 12, PINGRESP: 13 };

const enc = new TextEncoder();

function longueurRestante(n) {
  const o = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    o.push(b);
  } while (n > 0);
  return o;
}

function chaine(texte) {
  const b = enc.encode(texte);
  return [b.length >> 8, b.length & 0xff, ...b];
}

function paquet(octetType, corps) {
  const entete = [octetType, ...longueurRestante(corps.length)];
  const sortie = new Uint8Array(entete.length + corps.length);
  sortie.set(entete, 0);
  sortie.set(corps, entete.length);
  return sortie;
}

export function encoderConnect(idClient, gardeS = 30) {
  return paquet(T.CONNECT << 4, Uint8Array.from([...chaine('MQTT'), 4, 0x02, gardeS >> 8, gardeS & 0xff, ...chaine(idClient)]));
}

export function encoderSubscribe(idPaquet, sujet) {
  return paquet((T.SUBSCRIBE << 4) | 0x02, Uint8Array.from([idPaquet >> 8, idPaquet & 0xff, ...chaine(sujet), 0]));
}

export function encoderPublish(sujet, charge) {
  const s = chaine(sujet);
  const corps = new Uint8Array(s.length + charge.length);
  corps.set(s, 0);
  corps.set(charge, s.length);
  return paquet(T.PUBLISH << 4, corps);
}

export const encoderPing = () => Uint8Array.of(T.PINGREQ << 4, 0);

/** Découpe un flux d'octets en paquets complets : { type, sujet, charge } (charge et sujet pour PUBLISH, code pour CONNACK). */
export class AnalyseurMqtt {
  constructor() { this.reste = new Uint8Array(0); }

  alimenter(octets) {
    const tout = new Uint8Array(this.reste.length + octets.length);
    tout.set(this.reste, 0);
    tout.set(octets, this.reste.length);
    const paquets = [];
    let i = 0;
    for (;;) {
      if (i + 2 > tout.length) break;
      let mult = 1, valeur = 0, j = i + 1, fini = false;
      while (j < tout.length) {
        const b = tout[j++];
        valeur += (b & 0x7f) * mult;
        mult *= 128;
        if (!(b & 0x80)) { fini = true; break; }
      }
      if (!fini || j + valeur > tout.length) break; // paquet incomplet : on attend la suite
      const type = tout[i] >> 4;
      const corps = tout.subarray(j, j + valeur);
      if (type === T.PUBLISH) {
        const lg = (corps[0] << 8) | corps[1];
        const qos = (tout[i] >> 1) & 3;
        const debut = 2 + lg + (qos > 0 ? 2 : 0);
        paquets.push({ type: 'publish', sujet: new TextDecoder().decode(corps.subarray(2, 2 + lg)), charge: corps.slice(debut) });
      } else if (type === T.CONNACK) paquets.push({ type: 'connack', code: corps[1] });
      else if (type === T.SUBACK) paquets.push({ type: 'suback' });
      else if (type === T.PINGRESP) paquets.push({ type: 'pingresp' });
      i = j + valeur;
    }
    this.reste = tout.slice(i);
    return paquets;
  }
}

/**
 * Canal de trames par un relais MQTT : publie sur `sujetEmission`, reçoit sur `sujetReception`.
 * Événements : « ouvert » (detail : { relais }), « ferme », « trame » (detail : Uint8Array), « journal » (detail : texte).
 */
export class CanalMqtt extends EventTarget {
  constructor({ sujetEmission, sujetReception, relais = RELAIS_MQTT }) {
    super();
    this.sujetEmission = sujetEmission;
    this.sujetReception = sujetReception;
    this.relais = relais;
    this.ouvert = false;
    this.ws = null;
    this._voulu = false;
    this._ping = null;
    this._dernierPaquet = 0;
  }

  _noter(t) { this.dispatchEvent(new CustomEvent('journal', { detail: t })); }

  async ouvrir() {
    this._voulu = true;
    for (const url of this.relais) {
      if (!this._voulu) return false;
      this._noter(`Relais Internet : essai de ${new URL(url).host}…`);
      if (await this._essayer(url)) return true;
    }
    this._noter('Aucun relais Internet joignable (le réseau bloque peut-être les connexions sortantes).');
    return false;
  }

  _essayer(url) {
    return new Promise((resolve) => {
      let ws;
      try { ws = new WebSocket(url, 'mqtt'); } catch { resolve(false); return; }
      ws.binaryType = 'arraybuffer';
      const analyseur = new AnalyseurMqtt();
      let accepte = false;
      const garde = setTimeout(() => { if (!accepte) { try { ws.close(); } catch { /* fermé */ } resolve(false); } }, 6000);
      const echec = () => { clearTimeout(garde); if (!accepte) resolve(false); else this._perdu(); };
      ws.onerror = echec;
      ws.onclose = echec;
      ws.onopen = () => ws.send(encoderConnect(`rv${Math.random().toString(36).slice(2, 12)}`));
      ws.onmessage = (ev) => {
        this._dernierPaquet = performance.now();
        for (const p of analyseur.alimenter(new Uint8Array(ev.data))) {
          if (p.type === 'connack') {
            if (p.code !== 0) { clearTimeout(garde); try { ws.close(); } catch { /* fermé */ } resolve(false); return; }
            ws.send(encoderSubscribe(1, this.sujetReception));
          } else if (p.type === 'suback' && !accepte) {
            accepte = true;
            clearTimeout(garde);
            this.ws = ws;
            this.ouvert = true;
            // Une connexion WebSocket peut rester « ouverte » des minutes après un changement de point d'accès Wi-Fi ou une sortie de
            // zone (la liaison est morte mais personne ne le dit). Un PINGREQ toutes les 4 s, et si le relais ne répond rien
            // pendant 10 s, on la déclare perdue : la boucle de reconnexion prend le relais.
            this._dernierPaquet = performance.now();
            this._ping = setInterval(() => {
              if (performance.now() - this._dernierPaquet > 10000) { try { ws.close(); } catch { /* fermé */ } this._perdu(); return; }
              try { ws.send(encoderPing()); } catch { /* perdu */ }
            }, 4000);
            this.dispatchEvent(new CustomEvent('ouvert', { detail: { relais: new URL(url).host } }));
            resolve(true);
          } else if (p.type === 'publish' && p.sujet === this.sujetReception) {
            this.dispatchEvent(new CustomEvent('trame', { detail: p.charge }));
          }
        }
      };
    });
  }

  _perdu() {
    if (!this.ouvert) return;
    this.ouvert = false;
    clearInterval(this._ping);
    this.dispatchEvent(new CustomEvent('ferme'));
  }

  envoyer(trame) {
    if (!this.ouvert || this.ws?.readyState !== WebSocket.OPEN) return false;
    try { this.ws.send(encoderPublish(this.sujetEmission, trame)); return true; } catch { return false; }
  }

  get enAttente() { return this.ws?.bufferedAmount ?? 0; }

  fermer() {
    this._voulu = false;
    const etait = this.ouvert;
    this.ouvert = false;
    clearInterval(this._ping);
    try { this.ws?.close(); } catch { /* fermé */ }
    this.ws = null;
    if (etait) this.dispatchEvent(new CustomEvent('ferme'));
  }
}
