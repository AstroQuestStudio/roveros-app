// ecran-noir.js — « mode écran éteint » du téléphone posé sur le rover (relais). Une page web ne peut pas éteindre l'écran ni le
// verrouiller sans geler les liaisons (BLE, relais, caméra, audio). Le verrou d'écran (Wake Lock) reste donc ACTIF, et un voile
// noir plein écran couvre l'écran : sur un écran OLED, du noir pur consomme presque rien. Tout reste actif dessous.
//
// Partie PURE : décisions (inactivité, blocages, réveils) et détecteur de geste, avec une horloge injectée (tests).
// Partie DOM (monterVoile) : le voile, le petit point d'état et le bandeau « Micro actif » au-dessus du voile.

export const DELAI_AUTO_MS = 30000; // inactivité avant noir automatique (mode relais, rover connecté)
export const DELAI_PERTE_MS = 5000; // perte de liaison (rover ou PC) qui réveille le téléphone
export const DELAI_REGLAGE_CAMERA_MS = 10000; // après une commande de réglage caméra, pas de noir pendant ce délai
export const APPUI_LONG_MS = 1500; // appui long volontaire
export const APPUI_BREF_MAX_MS = 600; // un « tap » plus court que cela compte pour le triple appui
export const TRIPLE_FENETRE_MS = 900; // les trois taps doivent tenir dans cette fenêtre
export const POINT_VISIBLE_MS = 10000; // le petit point d'état disparaît après 10 s
export const CLE_AUTO = 'roveros.ecran.auto';

/** Réglage « Écran noir automatique » : activé par défaut (il ne s'applique qu'en mode relais) ; tolérant au stockage. */
export function lireReglageAuto(stockage) {
  try {
    const v = stockage?.getItem(CLE_AUTO);
    return v === null || v === undefined ? true : v === '1';
  } catch { return true; }
}

export function ecrireReglageAuto(stockage, on) {
  try { stockage?.setItem(CLE_AUTO, on ? '1' : '0'); return true; } catch { return false; }
}

/** Pourquoi on ne peut PAS noircir l'écran (ou null). Vaut pour le bouton, l'automatique et l'ordre du PC. */
export function raisonBlocage({ urgence, reglageCamera, relayActif }) {
  if (urgence) return "arrêt d'urgence actif";
  if (reglageCamera) return 'réglage de la caméra en cours';
  if (!relayActif) return 'mode manette locale : le téléphone pilote lui-même';
  return null;
}

/** Faut-il noircir automatiquement ? Mode relais, rover connecté, inactivité atteinte, aucun blocage, réglage automatique activé. */
export function doitSeNoircir({ auto, relayActif, roverConnecte, inactiviteMs, urgence, reglageCamera }) {
  return !!auto && !!roverConnecte && inactiviteMs >= DELAI_AUTO_MS
    && raisonBlocage({ urgence, reglageCamera, relayActif }) === null;
}

/** Pourquoi le voile doit se retirer tout seul (ou null). Les durées sont en ms depuis le début de la perte, 0 si pas de perte. */
export function raisonReveil({ urgence, attention, perteRoverMs = 0, pertePcMs = 0, batterie, moteursEnPanne }) {
  if (urgence) return "arrêt d'urgence déclenché";
  if (attention) return 'demande d’attention du PC (nouveau message)';
  if (perteRoverMs > DELAI_PERTE_MS) return 'liaison avec le rover perdue depuis plus de 5 s';
  if (pertePcMs > DELAI_PERTE_MS) return 'liaison avec le PC perdue depuis plus de 5 s';
  if (batterie) return 'tension basse';
  if (moteursEnPanne) return 'panne du pilote moteurs';
  return null;
}

/**
 * Le geste volontaire qui réveille : appui long de 1,5 s (déclenché pendant l'appui), ou triple appui rapide (trois taps de
 * moins de 600 ms, dans une fenêtre de 900 ms). Un appui simple, ou un appui de 0,6 à 1,5 s, ne fait rien.
 */
export class DetecteurReveil {
  constructor({ horloge = () => performance.now() } = {}) {
    this.horloge = horloge;
    this._debut = null; // début de l'appui en cours
    this._declenche = false; // l'appui long a déjà réveillé : le relâcher ne compte plus
    this._taps = []; // instants des taps brefs récents
  }

  /** Un doigt se pose. Renvoie 'reveil' si ce geste réveille (rien ici, l'appui long est vu par tick()). */
  appuyer(t = this.horloge()) {
    if (this._debut === null) { this._debut = t; this._declenche = false; }
    return null;
  }

  /** Appel régulier pendant qu'un doigt est posé : 'reveil' dès que l'appui dépasse 1,5 s. */
  tick(t = this.horloge()) {
    if (this._debut === null || this._declenche) return null;
    if (t - this._debut >= APPUI_LONG_MS) { this._declenche = true; this._taps = []; return 'reveil'; }
    return null;
  }

  /** Le doigt se lève : compte un tap bref, ou ne fait rien si l'appui était trop long ou a déjà réveillé. */
  relacher(t = this.horloge()) {
    if (this._debut === null) return null;
    const duree = t - this._debut;
    const declenche = this._declenche;
    this._debut = null;
    this._declenche = false;
    if (declenche || duree > APPUI_BREF_MAX_MS) return null;
    this._taps = this._taps.filter((x) => t - x <= TRIPLE_FENETRE_MS);
    this._taps.push(t);
    if (this._taps.length >= 3) { this._taps = []; return 'reveil'; }
    return null;
  }
}

/**
 * La mémoire de l'écran éteint. Événements : « change » ({ noir, motif }). `ctx` (à chaque tick) :
 * { relayActif, roverConnecte, pcConnecte, urgence, reglageCamera, batterie, moteursEnPanne }.
 */
export class EcranNoir extends EventTarget {
  constructor({ horloge = () => performance.now(), auto = true } = {}) {
    super();
    this.horloge = horloge;
    this.auto = !!auto;
    this.noir = false;
    this.motif = '';
    this.dernierGeste = horloge();
    this.detecteur = new DetecteurReveil({ horloge });
    this._pertes = { rover: null, pc: null }; // instant où la liaison a commencé à manquer
    this._pcVu = false; // le PC a-t-il déjà été connecté (sinon son absence n'est pas une perte)
    this._attention = false;
    this._roverAvant = false; // rover connecté au tick précédent (front montant = compte à rebours depuis la connexion)
  }

  _emettre() { this.dispatchEvent(new CustomEvent('change', { detail: { noir: this.noir, motif: this.motif } })); }

  setAuto(on) { this.auto = !!on; }

  /** Tout geste sur l'écran (même non volontaire) remet le compteur d'inactivité à zéro. */
  interaction(t = this.horloge()) { this.dernierGeste = t; }

  appuyer(t = this.horloge()) { this.interaction(t); this.detecteur.appuyer(t); }

  relacher(t = this.horloge()) {
    this.interaction(t);
    if (this.detecteur.relacher(t) === 'reveil') this.allumer('geste volontaire', t);
  }

  /** Une demande d'attention du PC (nouveau message) : réveille au prochain tick si le voile est là. */
  attention() { this._attention = true; }

  /** Noircit si rien ne l'interdit. Renvoie { ok, raison }. */
  noircirDemande(ctx, motif = 'demande', t = this.horloge()) {
    const raison = raisonBlocage({ urgence: ctx.urgence, reglageCamera: ctx.reglageCamera, relayActif: ctx.relayActif });
    if (raison) return { ok: false, raison };
    this.noircir(motif, t);
    return { ok: true, raison: null };
  }

  /** Allume toujours (un ordre « allumé » est accepté en toutes circonstances). */
  allumerDemande(motif = 'demande', t = this.horloge()) { this.allumer(motif, t); }

  noircir(motif, t = this.horloge()) {
    if (this.noir) return;
    this.noir = true;
    this.motif = motif;
    this._pertes = { rover: null, pc: null };
    this._emettre();
  }

  allumer(motif, t = this.horloge()) {
    this.dernierGeste = t; // un réveil ne doit pas re-noircir tout de suite
    if (!this.noir) return;
    this.noir = false;
    this.motif = motif;
    this._attention = false;
    this._emettre();
  }

  _suivre(cle, perdu, t) {
    if (perdu) this._pertes[cle] ??= t;
    else this._pertes[cle] = null;
  }

  _duree(cle, t) { return this._pertes[cle] === null ? 0 : t - this._pertes[cle]; }

  /** Avance tout : geste de réveil, pertes de liaison, réveils automatiques, noir automatique. */
  tick(t = this.horloge(), ctx) {
    if (this.detecteur.tick(t) === 'reveil') this.allumer('geste volontaire', t);
    if (ctx.pcConnecte) this._pcVu = true;
    if (ctx.roverConnecte && !this._roverAvant) this.interaction(t); // les 30 s courent depuis la connexion du rover
    this._roverAvant = !!ctx.roverConnecte;
    this._suivre('rover', !ctx.roverConnecte, t);
    this._suivre('pc', ctx.relayActif && this._pcVu && !ctx.pcConnecte, t);
    if (this.noir) {
      const raison = raisonReveil({
        urgence: ctx.urgence,
        attention: this._attention,
        perteRoverMs: this._duree('rover', t),
        pertePcMs: this._duree('pc', t),
        batterie: ctx.batterie,
        moteursEnPanne: ctx.moteursEnPanne,
      });
      this._attention = false;
      if (raison) this.allumer(raison, t);
      return;
    }
    this._attention = false;
    if (doitSeNoircir({
      auto: this.auto,
      relayActif: ctx.relayActif,
      roverConnecte: ctx.roverConnecte,
      inactiviteMs: t - this.dernierGeste,
      urgence: ctx.urgence,
      reglageCamera: ctx.reglageCamera,
    })) this.noircir('inactivité de 30 s (mode relais)', t);
  }
}

/**
 * Le voile dans la page (DOM minimal) : un calque noir plein écran, un petit point d'état qui s'éteint après 10 s, et le
 * bandeau « Micro actif » AU-DESSUS du voile quand le micro du téléphone envoie (obligation de transparence).
 */
export function monterVoile(doc = globalThis.document, { surAppui = () => {}, surRelache = () => {} } = {}) {
  const voile = doc.createElement('div');
  voile.id = 'ecran-noir';
  voile.hidden = true;
  voile.setAttribute('aria-hidden', 'true');
  const point = doc.createElement('span');
  point.className = 'ecran-point';
  voile.appendChild(point);
  const bandeau = doc.createElement('div');
  bandeau.id = 'ecran-micro';
  bandeau.hidden = true;
  bandeau.setAttribute('role', 'status');
  bandeau.textContent = "Micro actif : le PC écoute en direct ce qui se dit ici. Rien n'est enregistré.";
  doc.body.append(voile, bandeau);
  let minuterie = null;
  voile.addEventListener('pointerdown', (ev) => { ev.preventDefault(); surAppui(performance.now()); });
  const relache = (ev) => { ev.preventDefault(); surRelache(performance.now()); };
  voile.addEventListener('pointerup', relache);
  voile.addEventListener('pointercancel', relache);

  return {
    voile,
    bandeau,
    point,
    /** Affiche ou retire le voile. `couleur` : 'ok' (liaisons là) ou 'alerte' (un problème). */
    afficher(noir, { microActif = false, couleur = 'ok' } = {}) {
      voile.hidden = !noir;
      bandeau.hidden = !(noir && microActif);
      point.className = `ecran-point ${couleur}`;
      if (noir) {
        point.classList.add('visible');
        clearTimeout(minuterie);
        minuterie = setTimeout(() => point.classList.remove('visible'), POINT_VISIBLE_MS);
      } else {
        clearTimeout(minuterie);
      }
    },
  };
}
