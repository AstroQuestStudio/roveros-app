// Sensibilité du micro du PC (js/micro-pc.js) : bornes et stockage, gain d'entrée, niveleur de voix, porte de bruit,
// plafond, vitesse de montée et de descente, alerte de niveau trop bas. Signaux synthétiques (sinus, silence, bruit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SENSIBILITE_DEFAUT, SENSIBILITE_MIN, SENSIBILITE_MAX, CLE_SENSIBILITE,
  lireSensibilite, ecrireSensibilite, gainEntree, appliquerGainEntree, niveauDbfs, niveauRms,
  NiveleurVoix, AlerteNiveau,
} from '../js/micro-pc.js';

const RACINE = join(dirname(fileURLToPath(import.meta.url)), '..');

const FS = 16000;
const BLOC_S = 0.02; // blocs de 20 ms
const N = Math.round(FS * BLOC_S);
const dbVersLin = (db) => 10 ** (db / 20);
const enDb = (lin) => 20 * Math.log10(lin);

/** Générateur pseudo-aléatoire déterministe (mulberry32) : bruit reproductible, sans Math.random. */
function generateur(graine) {
  let s = graine >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Blocs de sinus 200 Hz à un niveau RMS donné (dBFS). Le sinus de RMS r a une amplitude r·√2. */
function blocsSinus(dbfs, nBlocs, k0 = 0) {
  const amp = dbVersLin(dbfs) * Math.SQRT2;
  const blocs = [];
  let k = k0;
  for (let b = 0; b < nBlocs; b++) {
    const x = new Float32Array(N);
    for (let i = 0; i < N; i++, k++) x[i] = amp * Math.sin((2 * Math.PI * 200 * k) / FS);
    blocs.push(x);
  }
  return blocs;
}

/** Blocs de bruit blanc (uniforme) à un niveau RMS donné (dBFS). Une loi uniforme sur [−1, 1] a un RMS de 1/√3. */
function blocsBruit(dbfs, nBlocs, graine = 7) {
  const r = generateur(graine);
  const echelle = dbVersLin(dbfs) * Math.sqrt(3);
  const blocs = [];
  for (let b = 0; b < nBlocs; b++) {
    const x = new Float32Array(N);
    for (let i = 0; i < N; i++) x[i] = echelle * (2 * r() - 1);
    blocs.push(x);
  }
  return blocs;
}

const blocsSilence = (nBlocs) => Array.from({ length: nBlocs }, () => new Float32Array(N));

/** Fait passer des blocs dans un niveleur, et renvoie le gain après chaque bloc (et la sortie du dernier). */
function passer(niveleur, blocs) {
  const gains = [];
  let sortie = null;
  for (const b of blocs) {
    sortie = niveleur.traiter(b, BLOC_S);
    gains.push(niveleur.gain);
  }
  return { gains, sortie };
}

const stockageMemoire = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), _m: m };
};
const stockageCasse = {
  getItem() { throw new Error('SecurityError'); },
  setItem() { throw new Error('QuotaExceededError'); },
};

// ----------------------------------------------------------------------------
// Bornes, défaut et stockage
// ----------------------------------------------------------------------------

test('sensibilité : constantes par défaut, bornes et clé de stockage', () => {
  assert.equal(SENSIBILITE_DEFAUT, 3);
  assert.equal(SENSIBILITE_MIN, 1);
  assert.equal(SENSIBILITE_MAX, 8);
  assert.equal(CLE_SENSIBILITE, 'roveros.voix.sensibilite');
});

test('lireSensibilite : rien de stocké, stockage qui lève, valeur hors bornes, non numérique', () => {
  assert.equal(lireSensibilite(stockageMemoire()), 3, 'rien de stocké : défaut (pas 1 comme Number(null))');
  assert.equal(lireSensibilite(null), 3, 'pas de stockage : défaut');
  assert.equal(lireSensibilite(stockageCasse), 3, 'le stockage lève une erreur : défaut, sans propager');
  const m = stockageMemoire();
  m.setItem(CLE_SENSIBILITE, '99');
  assert.equal(lireSensibilite(m), 8, 'hors bornes haute : ramenée à 8');
  m.setItem(CLE_SENSIBILITE, '0');
  assert.equal(lireSensibilite(m), 1, 'hors bornes basse : ramenée à 1');
  m.setItem(CLE_SENSIBILITE, 'abc');
  assert.equal(lireSensibilite(m), 3, 'non numérique : défaut');
  m.setItem(CLE_SENSIBILITE, '');
  assert.equal(lireSensibilite(m), 3, 'chaîne vide : défaut');
  m.setItem(CLE_SENSIBILITE, '2.5');
  assert.equal(lireSensibilite(m), 2.5, 'pas de 0,5 conservé');
});

test('ecrireSensibilite : valeur bornée renvoyée et stockée, tolérante aux erreurs', () => {
  const m = stockageMemoire();
  assert.equal(ecrireSensibilite(m, 99), 8);
  assert.equal(m._m.get(CLE_SENSIBILITE), '8');
  assert.equal(ecrireSensibilite(m, 'abc'), 3);
  assert.equal(ecrireSensibilite(m, 4.5), 4.5);
  assert.equal(lireSensibilite(m), 4.5, 'aller-retour');
  assert.equal(ecrireSensibilite(stockageCasse, 6), 6, 'stockage refusé : la valeur effective est quand même renvoyée');
  assert.equal(ecrireSensibilite(null, 2), 2);
});

test('gainEntree : la sensibilité est le gain, bornée', () => {
  assert.equal(gainEntree(3), 3);
  assert.equal(gainEntree(99), 8);
  assert.equal(gainEntree(0), 1);
  assert.equal(gainEntree(-4), 1);
  assert.equal(gainEntree('abc'), 3);
});

test("appliquerGainEntree : gain supérieur à 1 sans écrêtage, entrée intacte, nouveau tableau", () => {
  const entree = Float32Array.from([0.5, -0.5, 0.2]);
  const sortie = appliquerGainEntree(entree, 3);
  assert.equal(sortie[0], 1.5, '0,5 × 3 = 1,5 : pas écrêté');
  assert.equal(sortie[1], -1.5);
  assert.ok(Math.abs(sortie[2] - 0.6) < 1e-6);
  assert.deepEqual(Array.from(entree), [0.5, -0.5, Math.fround(0.2)], "l'entrée n'est pas modifiée");
  assert.notEqual(sortie, entree);
});

test("chaîne d'entrée : pas d'écrêtage avant le niveleur (parole à −8 dBFS, sensibilité 3)", () => {
  // Régression : un écrêtage à ±1 après le gain ×3 aplatissait les crêtes (crête/RMS 1,16 au lieu de √2)
  const crete = Math.max(...appliquerGainEntree(blocsSinus(-8, 1)[0], 3).map(Math.abs));
  assert.ok(crete > 1, `après ×3 la crête vaut ${crete.toFixed(3)} : elle doit pouvoir dépasser 1`);
  const niveleur = new NiveleurVoix();
  passer(niveleur, Array.from({ length: 250 }, (_, b) => appliquerGainEntree(blocsSinus(-8, 1, b * N)[0], 3)));
  const dernier = niveleur.traiter(appliquerGainEntree(blocsSinus(-8, 1, 250 * N)[0], 3), BLOC_S);
  const rms = niveauRms(dernier);
  assert.ok(Math.abs(Math.max(...dernier.map(Math.abs)) / rms - Math.SQRT2) < 0.05, 'forme du sinus conservée (crête/RMS ≈ √2)');
  assert.ok(Math.abs(enDb(rms) - -18) < 3, `niveau ${enDb(rms).toFixed(2)} dBFS, attendu −18 ±3`);
});

test('niveauDbfs : 20·log10 du RMS, plancher −120 pour un signal nul ou négatif', () => {
  assert.equal(niveauDbfs(1), 0);
  assert.ok(Math.abs(niveauDbfs(0.1) - -20) < 1e-9);
  assert.equal(niveauDbfs(0), -120);
  assert.equal(niveauDbfs(-3), -120);
  assert.equal(niveauDbfs(1e-9), -120, 'sous le plancher : −120');
});

// ----------------------------------------------------------------------------
// Niveleur de voix
// ----------------------------------------------------------------------------

test('NiveleurVoix : une parole à −30 dBFS converge vers −18 dBFS (±3 dB)', () => {
  const niveleur = new NiveleurVoix();
  passer(niveleur, blocsSinus(-30, 250)); // 5 s de parole
  const sortie = niveleur.traiter(blocsSinus(-30, 1, 250 * N)[0], BLOC_S);
  const dbSortie = enDb(niveauRms(sortie));
  assert.ok(Math.abs(dbSortie - -18) < 3, `niveau de sortie ${dbSortie.toFixed(2)} dBFS, attendu −18 ±3`);
  assert.ok(Math.abs(enDb(niveleur.gain) - 12) < 1, `gain ${enDb(niveleur.gain).toFixed(2)} dB, attendu ≈ +12 dB`);
});

test('NiveleurVoix : sur un silence à −70 dBFS, le gain ne dépasse pas sa valeur initiale (porte de bruit)', () => {
  const niveleur = new NiveleurVoix();
  const g0 = niveleur.gain;
  const { gains } = passer(niveleur, blocsBruit(-70, 300)); // 6 s de souffle faible
  for (const g of gains) assert.ok(g <= g0 + 1e-12, `gain ${g} au-dessus de la valeur initiale ${g0}`);
  const silence = new NiveleurVoix();
  const g1 = passer(silence, blocsSilence(300)).gains;
  assert.ok(g1.every((g) => g <= 1 + 1e-12), 'silence total : pas d amplification');
});

test('NiveleurVoix : sous la porte, le gain redescend vers ×1 après une parole', () => {
  const niveleur = new NiveleurVoix();
  passer(niveleur, blocsSinus(-30, 150)); // 3 s de parole : le gain monte
  assert.ok(niveleur.gain > 2, `gain après la parole : ${niveleur.gain.toFixed(2)}`);
  passer(niveleur, blocsBruit(-70, 100)); // 2 s de souffle sous la porte
  assert.ok(Math.abs(niveleur.gain - 1) < 1e-9, `gain redescendu à ${niveleur.gain}, attendu 1`);
});

test('NiveleurVoix : plafond ×12, jamais dépassé, atteint pour un signal juste au-dessus de la porte', () => {
  const niveleur = new NiveleurVoix();
  // −52 dBFS : au-dessus de la porte (−55), mais il faudrait ×60 pour −18 dBFS : le plafond joue
  const { gains } = passer(niveleur, blocsSinus(-52, 350)); // 7 s : la montée de 21,6 dB prend 3,6 s
  assert.ok(gains.every((g) => g <= 12 + 1e-9), 'le gain ne dépasse jamais ×12');
  assert.ok(Math.abs(niveleur.gain - 12) < 1e-6, `gain final ${niveleur.gain}, attendu 12`);
});

test('NiveleurVoix : une sortie reste dans [−1, 1] même avec le gain maximal', () => {
  const niveleur = new NiveleurVoix();
  passer(niveleur, blocsSinus(-52, 350));
  const fort = blocsSinus(-6, 1)[0]; // amplitude ≈ 0,7 : ×12 dépasserait 1 sans la borne
  const sortie = niveleur.traiter(fort, BLOC_S);
  assert.ok(sortie.every((v) => v >= -1 && v <= 1), 'bornée à ±1 en amont du limiteur');
});

test('NiveleurVoix : la montée est plus lente que la descente (échelon)', () => {
  // Montée : de ×1 à une parole à −30 dBFS, 0,5 s
  const haut = new NiveleurVoix();
  const dbAvant = enDb(haut.gain);
  passer(haut, blocsSinus(-30, 25));
  const montee = enDb(haut.gain) - dbAvant;

  // Descente : ×12 (parole à −30 dBFS maintenue), puis échelon à −6 dBFS, 0,5 s
  const bas = new NiveleurVoix();
  passer(bas, blocsSinus(-30, 250));
  const avant = enDb(bas.gain);
  passer(bas, blocsSinus(-6, 25, 250 * N));
  const descente = avant - enDb(bas.gain);

  assert.ok(montee > 0 && montee <= 3 + 1e-6, `montée ${montee.toFixed(2)} dB en 0,5 s, au plus 3 dB (6 dB/s)`);
  assert.ok(descente >= 2 * montee, `descente ${descente.toFixed(2)} dB en 0,5 s, attendue au moins le double de la montée`);
});

test('NiveleurVoix : accepte aussi un RMS par bloc (nombre), et renvoie le gain', () => {
  const niveleur = new NiveleurVoix();
  const g = niveleur.traiter(dbVersLin(-30), BLOC_S);
  assert.equal(typeof g, 'number');
  assert.equal(g, niveleur.gain);
  assert.ok(g > 1, 'un RMS de −30 dBFS fait monter le gain');
});

test('NiveleurVoix : traiter renvoie un nouveau tableau et ne modifie pas le bloc', () => {
  const niveleur = new NiveleurVoix();
  const bloc = blocsSinus(-30, 1)[0];
  const copie = Float32Array.from(bloc);
  const sortie = niveleur.traiter(bloc, BLOC_S);
  assert.notEqual(sortie, bloc);
  assert.deepEqual(Array.from(bloc), Array.from(copie));
});

// ----------------------------------------------------------------------------
// Alerte de niveau trop bas
// ----------------------------------------------------------------------------

test('AlerteNiveau : déclenche après 2 s sous −40 dBFS, bouton enfoncé, une seule fois', () => {
  const a = new AlerteNiveau();
  assert.equal(a.pousser(-50, 0, true), false);
  assert.equal(a.pousser(-50, 0.5, true), false);
  assert.equal(a.pousser(-50, 1.0, true), false);
  assert.equal(a.pousser(-50, 1.9, true), false, 'à 1,9 s : pas encore');
  assert.equal(a.pousser(-50, 2.05, true), true, 'à 2,05 s : déclenchée');
  assert.equal(a.pousser(-50, 2.5, true), false, 'une seule fois');
  assert.equal(a.pousser(-50, 4, true), false, 'toujours une seule fois');
});

test('AlerteNiveau : jamais sans bouton enfoncé', () => {
  const a = new AlerteNiveau();
  for (let t = 0; t <= 10; t += 0.1) assert.equal(a.pousser(-60, t, false), false, `t=${t.toFixed(1)}`);
});

test('AlerteNiveau : pas de déclenchement au-dessus du seuil', () => {
  const a = new AlerteNiveau();
  for (let t = 0; t <= 5; t += 0.1) assert.equal(a.pousser(-30, t, true), false);
});

test('AlerteNiveau : réarmée quand le niveau remonte au seuil', () => {
  const a = new AlerteNiveau();
  assert.equal(a.pousser(-50, 0, true), false);
  assert.equal(a.pousser(-50, 2.05, true), true);
  assert.equal(a.pousser(-30, 2.2, true), false, 'le niveau remonte : réarmée, compte à zéro');
  assert.equal(a.pousser(-50, 2.3, true), false, 'nouvelle baisse : le compte repart à 2,3 s');
  assert.equal(a.pousser(-50, 4.2, true), false, 'à 4,2 s : seulement 1,9 s depuis 2,3 s');
  assert.equal(a.pousser(-50, 4.4, true), true, 'à 4,4 s : 2,1 s depuis 2,3 s : redéclenchée');
});

test('AlerteNiveau : relâcher le bouton réarme et remet le compte à zéro (sans cumul)', () => {
  const a = new AlerteNiveau();
  assert.equal(a.pousser(-50, 0, true), false);
  assert.equal(a.pousser(-50, 1.5, true), false);
  assert.equal(a.pousser(-50, 1.6, false), false, 'bouton relâché');
  assert.equal(a.pousser(-50, 1.7, true), false, 'reprise : le compte repart à 1,7 s');
  assert.equal(a.pousser(-50, 2.05, true), false, 'pas de cumul : 0,35 s seulement depuis la reprise');
  assert.equal(a.pousser(-50, 3.8, true), true, 'à 3,8 s : 2,1 s depuis la reprise');
});

// ----------------------------------------------------------------------------
// Câblage dans l'émission : ordre de la chaîne, après la garde d'écoute
// ----------------------------------------------------------------------------

test("EmissionMicro._bloc : gain d'entrée, niveleur puis limiteur doux, après la garde d'écoute", () => {
  const src = readFileSync(join(RACINE, 'js/micro-pc.js'), 'utf8');
  const debut = src.indexOf('  _bloc(entree, fIn, fOut) {');
  const fin = src.indexOf('  /** Régule le débit Opus', debut);
  assert.ok(debut > 0 && fin > debut, '_bloc introuvable');
  const corps = src.slice(debut, fin);
  const garde = corps.indexOf('if (!ecoute)');
  const gain = corps.indexOf('appliquerGainEntree(copie');
  const niveleur = corps.indexOf('this._niveleur.traiter(');
  const limiteur = corps.indexOf('limiteurDoux(this._niveleur');
  const encodage = corps.indexOf('this._decoupeur.pousser(copie)');
  assert.ok(garde > 0 && gain > garde, "le gain d'entrée est après la garde d'écoute");
  // limiteurDoux(this._niveleur.traiter(...)) : le niveleur est l'appel imbriqué, donc exécuté avant le limiteur
  assert.ok(niveleur > 0 && gain < niveleur, 'le gain d entrée précède le niveleur');
  assert.ok(limiteur > 0 && limiteur < encodage, 'le limiteur précède l encodage');
  assert.ok(gain < limiteur, 'ordre : gain, niveleur, limiteur, encodage');
});
