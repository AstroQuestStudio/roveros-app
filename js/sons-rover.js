// sons-rover.js — la banque de sons du rover : des fichiers audio légers (WAV, MP3…) listés dans sons/index.json. Le poste de
// contrôle (PC) déclenche un son par son IDENTIFIANT (un ordre court) ; le téléphone posé sur le rover le joue par son haut-parleur,
// depuis son cache (le service worker garde les fichiers de sw.js). Le son ne traverse donc jamais la liaison.
//
// Partie PURE (testable sous Node) : validation de l'index, ordre d'affichage avec les favoris, raccourcis 1 à 9, décision de
// coupure. Partie navigateur : BanqueSonsPc (liste et boutons) et LecteurSonsTel (décodage et lecture). Aucune liste de sons
// n'est codée en dur : tout vient de l'index, qui peut évoluer.

import { toucheEditable } from './micro-pc.js';

export const ID_SON = /^[A-Za-z0-9][A-Za-z0-9-]{0,23}$/;
const FICHIER_SON = /^sons\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(wav|mp3|ogg|m4a)$/i;
export const CLE_FAVORIS = 'roveros.sons.favoris';
export const NOM_FAVORIS = 'Favoris';
/** Le son du tir a son propre gros bouton (avec le recul du rover) : il n'apparaît pas dans la grille. */
export const TIR_ID = 'tir';

/**
 * Valide la liste lue dans index.json. Un élément invalide est ignoré (et compté), jamais une erreur fatale.
 * Règles : id stable (ID_SON), fichier relatif sous sons/ sans « .. », nom et catégorie en texte, durée positive, id unique.
 */
export function validerIndex(json) {
  const sons = [];
  let rejetes = 0;
  const vus = new Set();
  if (!Array.isArray(json)) return { sons, rejetes };
  for (const s of json) {
    const ok = s && typeof s === 'object'
      && typeof s.id === 'string' && ID_SON.test(s.id) && !vus.has(s.id)
      && typeof s.nom === 'string' && s.nom.trim().length > 0 && s.nom.length <= 200
      && typeof s.fichier === 'string' && FICHIER_SON.test(s.fichier) && !s.fichier.includes('..');
    if (!ok) { rejetes++; continue; }
    vus.add(s.id);
    sons.push({
      id: s.id,
      nom: s.nom.trim(),
      categorie: typeof s.categorie === 'string' && s.categorie.trim() ? s.categorie.trim().slice(0, 40) : 'divers',
      fichier: s.fichier,
      mime: typeof s.mime === 'string' ? s.mime.slice(0, 40) : '',
      duree: Number.isFinite(s.duree) && s.duree > 0 ? s.duree : 2,
      voix: typeof s.voix === 'string' ? s.voix.slice(0, 40) : '',
    });
  }
  return { sons, rejetes };
}

/** Recherche un son par identifiant ; null si absent (le téléphone ignore alors l'ordre : son index peut être plus ancien). */
export const choisirSon = (sons, id) => sons.find((s) => s.id === id) ?? null;

/** Favoris lus dans le stockage du navigateur (localStorage) : tolère l'absence de stockage et le JSON abîmé. */
export function lireFavoris(stockage) {
  try {
    const v = JSON.parse(stockage?.getItem(CLE_FAVORIS) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && ID_SON.test(x)) : [];
  } catch { return []; }
}

/** Écrit les favoris ; un stockage indisponible (navigation privée, quota) n'interrompt rien. */
export function ecrireFavoris(stockage, favoris) {
  try { stockage?.setItem(CLE_FAVORIS, JSON.stringify([...new Set(favoris)].slice(0, 100))); return true; } catch { return false; }
}

/** Ajoute ou retire un favori. */
export function basculerFavori(favoris, id) {
  return favoris.includes(id) ? favoris.filter((x) => x !== id) : [...favoris, id];
}

/**
 * Groupes d'affichage : « Favoris » d'abord (s'il y en a), puis les catégories dans l'ordre de l'index.
 * Un son favori apparaît dans « Favoris » ET dans sa catégorie (on le retrouve à sa place).
 */
export function grouperSons(sons, favoris = []) {
  const groupes = [];
  const fav = sons.filter((s) => favoris.includes(s.id));
  if (fav.length) groupes.push({ categorie: NOM_FAVORIS, sons: fav });
  const parCat = new Map();
  for (const s of sons) {
    if (!parCat.has(s.categorie)) parCat.set(s.categorie, []);
    parCat.get(s.categorie).push(s);
  }
  for (const [categorie, liste] of parCat) groupes.push({ categorie, sons: liste });
  return groupes;
}

/** Ordre d'affichage à plat (favoris en premier) : sert aux raccourcis clavier. */
export const ordreAffichage = (sons, favoris = []) => grouperSons(sons, favoris).flatMap((g) => g.sons);

/** Raccourcis : touches « 1 » à « 9 » pour les neuf premiers sons de l'ordre d'affichage. */
export function raccourcis(sons, favoris = []) {
  const carte = new Map();
  ordreAffichage(sons, favoris).slice(0, 9).forEach((s, i) => carte.set(String(i + 1), s));
  return carte;
}

/**
 * Un nouveau son coupe celui qui joue (phrases qui ne se chevauchent pas), sauf si l'utilisateur a choisi « en plus ».
 * Renvoie { couper } : true si le son en cours doit être arrêté avant de jouer celui-ci.
 */
export function decisionDeclenchement(enCours, enPlus = false) {
  return { couper: !enPlus && enCours !== null && enCours !== undefined };
}

// ============================================================================
// Navigateur
// ============================================================================

/** Côté PC : charge l'index et le fournit à l'interface. Rien n'est joué ici. */
export class BanqueSonsPc {
  constructor({ url = 'sons/index.json', fetchFn = (...a) => globalThis.fetch(...a) } = {}) {
    this.url = url;
    this.fetchFn = fetchFn;
    this.sons = [];
    this.rejetes = 0;
  }

  async charger() {
    try {
      const rep = await this.fetchFn(this.url, { cache: 'no-cache' });
      if (!rep.ok) return this.sons;
      const r = validerIndex(await rep.json());
      this.sons = r.sons;
      this.rejetes = r.rejetes;
    } catch { /* hors ligne sans index : la grille reste vide */ }
    return this.sons;
  }
}

/** Côté téléphone : charge chaque son à la première demande (une seule fois), puis le garde en mémoire. */
export class LecteurSonsTel extends EventTarget {
  constructor({ sortie, url = 'sons/index.json', fetchFn = (...a) => globalThis.fetch(...a) }) {
    super();
    this.sortie = sortie;
    this.url = url;
    this.fetchFn = fetchFn;
    this.sons = [];
    this.tampons = new Map(); // id -> AudioBuffer décodé
    this.source = null;
    this.gainSons = null;
    this.compresseur = null;
    this.idEnCours = null;
    this.demande = 1; // volume demandé par le PC (0…1) : il ne peut que baisser celui du téléphone
  }

  async charger() {
    try {
      const rep = await this.fetchFn(this.url, { cache: 'no-cache' });
      if (rep.ok) this.sons = validerIndex(await rep.json()).sons;
    } catch { /* pas d'index : aucun son */ }
    return this.sons;
  }

  /** Chaîne de sortie : gain des sons -> compresseur (limiteur doux, contre la saturation) -> volume du téléphone. */
  _chaine(ctx) {
    if (this.gainSons) return;
    this.gainSons = ctx.createGain();
    this.compresseur = ctx.createDynamicsCompressor();
    this.compresseur.threshold.value = -6;
    this.compresseur.ratio.value = 12;
    this.gainSons.connect(this.compresseur);
    this.compresseur.connect(this.sortie.gain);
    this.gainSons.gain.value = this.demande;
  }

  /** Décode un son (et le garde). Renvoie l'AudioBuffer ou null si le fichier ne se charge pas. */
  async _tampon(ctx, son) {
    if (this.tampons.has(son.id)) return this.tampons.get(son.id);
    try {
      const rep = await this.fetchFn(son.fichier);
      if (!rep.ok) return null;
      const buf = await ctx.decodeAudioData(await rep.arrayBuffer());
      this.tampons.set(son.id, buf);
      return buf;
    } catch { return null; }
  }

  /** Précharge (à l'activation du haut-parleur) pour que la lecture soit immédiate. */
  async precharger(ctx) {
    for (const s of this.sons) await this._tampon(ctx, s);
  }

  /** Joue le son d'identifiant `id`. Renvoie true si la lecture part. */
  async jouer(id, { enPlus = false } = {}) {
    const son = choisirSon(this.sons, id);
    const ctx = this.sortie.assurer();
    if (!son || !ctx) return false;
    this._chaine(ctx);
    const buf = await this._tampon(ctx, son);
    if (!buf) return false;
    if (decisionDeclenchement(this.idEnCours, enPlus).couper) this.arreter();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gainSons);
    src.onended = () => { if (this.source === src) { this.source = null; this.idEnCours = null; this.dispatchEvent(new CustomEvent('fin', { detail: id })); } };
    this.source = src;
    this.idEnCours = id;
    src.start();
    this.dispatchEvent(new CustomEvent('debut', { detail: id }));
    return true;
  }

  /** Arrêt immédiat (Échap côté PC, arrêt d'urgence, liaison perdue, haut-parleur coupé). */
  arreter() {
    if (this.source) { try { this.source.stop(); } catch { /* déjà arrêté */ } }
    this.source = null;
    this.idEnCours = null;
  }

  /** Volume demandé par le PC (0…1). */
  reglerDemande(g) {
    this.demande = Math.max(0, Math.min(1, Number(g) || 0));
    if (this.gainSons) this.gainSons.gain.value = this.demande;
  }
}

/**
 * Panneau « Sons » du PC : un gros bouton par son, groupé par catégorie, favoris (☆) en tête, raccourcis 1 à 9 (touches seules,
 * quand rien d'autre n'a le focus), Échap = tout couper, curseur de volume, « en lecture : … ». `commandes` = { jouer(id, enPlus),
 * arreter(), volume(gain) }. `stockage` : localStorage (ou équivalent) pour les favoris. Renvoie { dispose }.
 * Le libellé « en lecture » est indicatif : le PC ne reçoit pas de confirmation de lecture ; il suit la durée du son.
 */
export const FENETRE_DOUBLON_MS = 600; // le même son n'est pas relancé pendant 600 ms (sauf « en plus » explicite)
export const PLAFOND_SONS_PAR_S = 4; // plafond d'ordres de son par seconde, au total

/**
 * Anti-spam des ordres de son, identique côté PC (avant l'envoi) et côté téléphone (avant la lecture). Horloge injectée.
 * accepter(id, enPlus) -> { ok, raison } où raison vaut 'doublon' ou 'cadence' quand l'ordre est refusé.
 */
export class FiltreSons {
  constructor({ horloge = () => performance.now(), fenetreMs = FENETRE_DOUBLON_MS, plafondParS = PLAFOND_SONS_PAR_S } = {}) {
    this.horloge = horloge;
    this.fenetreMs = fenetreMs;
    this.plafondParS = plafondParS;
    this.dernier = new Map();
    this.instants = [];
  }

  accepter(id, enPlus = false) {
    const t = this.horloge();
    if (!enPlus) {
      const d = this.dernier.get(id);
      if (d !== undefined && t - d < this.fenetreMs) return { ok: false, raison: 'doublon' };
    }
    this.instants = this.instants.filter((x) => t - x < 1000);
    if (this.instants.length >= this.plafondParS) return { ok: false, raison: 'cadence' };
    this.instants.push(t);
    this.dernier.set(id, t);
    return { ok: true, raison: '' };
  }
}

export function monterPanneauSons(racine, { sons: tous, stockage = globalThis.localStorage, commandes, doc = globalThis.document, peutRaccourci = () => true }) {
  const sons = tous.filter((s) => s.id !== TIR_ID);
  let favoris = lireFavoris(stockage);
  let minuterie = null;
  const enLecture = doc.getElementById('sons-en-lecture');

  const afficherEnCours = (son) => {
    clearTimeout(minuterie);
    if (enLecture) enLecture.textContent = son ? `en lecture : ${son.nom}` : '';
    if (son) minuterie = setTimeout(() => { if (enLecture) enLecture.textContent = ''; }, son.duree * 1000 + 200);
  };

  const declencher = (son) => {
    const enPlus = !!doc.getElementById('sons-en-plus')?.checked;
    commandes.jouer(son.id, enPlus);
    afficherEnCours(son);
  };

  const touches = () => raccourcis(sons, favoris);

  function rendre() {
    racine.textContent = '';
    if (sons.length === 0) {
      const vide = doc.createElement('p');
      vide.className = 'sons-vide';
      vide.textContent = 'Aucun son disponible (sons/index.json).';
      racine.appendChild(vide);
      return;
    }
    const carte = touches();
    for (const g of grouperSons(sons, favoris)) {
      const titre = doc.createElement('h3');
      titre.className = 'sons-categorie';
      titre.textContent = g.categorie;
      racine.appendChild(titre);
      const grille = doc.createElement('div');
      grille.className = 'sons-grille';
      for (const s of g.sons) {
        const ligne = doc.createElement('div');
        ligne.className = 'son';
        const bouton = doc.createElement('button');
        bouton.type = 'button';
        bouton.className = 'son-bouton';
        bouton.dataset.id = s.id;
        const touche = [...carte].find(([, v]) => v.id === s.id)?.[0];
        bouton.textContent = touche ? `${touche}  ${s.nom}` : s.nom;
        bouton.title = s.nom;
        bouton.addEventListener('click', () => declencher(s));
        const etoile = doc.createElement('button');
        etoile.type = 'button';
        etoile.className = 'son-favori';
        const est = favoris.includes(s.id);
        etoile.textContent = est ? '★' : '☆';
        etoile.setAttribute('aria-label', est ? `Retirer ${s.nom} des favoris` : `Mettre ${s.nom} en favori`);
        etoile.addEventListener('click', () => { favoris = basculerFavori(favoris, s.id); ecrireFavoris(stockage, favoris); rendre(); });
        ligne.append(bouton, etoile);
        grille.appendChild(ligne);
      }
      racine.appendChild(grille);
    }
  }

  const clavier = (ev) => {
    if (ev.repeat) return;
    if (ev.key === 'Escape') { commandes.arreter(); afficherEnCours(null); return; }
    if (ev.ctrlKey || ev.altKey || ev.metaKey) return; // une combinaison n'est jamais un raccourci de son
    if (toucheEditable(doc.activeElement)) return; // un champ de saisie a le focus : on ne déclenche rien
    if (!peutRaccourci()) return; // raccourcis seulement quand le panneau est ouvert ou sur l'écran de pilotage
    if (/^[1-9]$/.test(ev.key)) {
      const son = touches().get(ev.key);
      if (son) declencher(son);
    }
  };

  const tir = doc.getElementById('sons-tir');
  const onTir = () => commandes.tir?.();
  tir?.addEventListener('click', onTir);
  const volume = doc.getElementById('sons-volume');
  const onVolume = () => commandes.volume(Number(volume.value) / 100);
  const onArret = () => { commandes.arreter(); afficherEnCours(null); };
  const arret = doc.getElementById('sons-arreter');
  volume?.addEventListener('input', onVolume);
  arret?.addEventListener('click', onArret);
  doc.addEventListener('keydown', clavier);
  rendre();

  return {
    dispose() {
      clearTimeout(minuterie);
      volume?.removeEventListener('input', onVolume);
      arret?.removeEventListener('click', onArret);
      tir?.removeEventListener('click', onTir);
      doc.removeEventListener('keydown', clavier);
    },
  };
}
