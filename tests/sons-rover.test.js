// Tests de la banque de sons (js/sons-rover.js) : validation de l'index, favoris, ordre d'affichage, raccourcis 1 à 9,
// décision « un son coupe le précédent », panneau du PC, et cohérence avec sons/index.json et la liste du service worker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validerIndex, choisirSon, lireFavoris, ecrireFavoris, basculerFavori, grouperSons, ordreAffichage, raccourcis,
  decisionDeclenchement, LecteurSonsTel, CLE_FAVORIS,
} from '../js/sons-rover.js';

const RACINE = join(dirname(fileURLToPath(import.meta.url)), '..');
const lireIndexReel = () => JSON.parse(readFileSync(join(RACINE, 'sons', 'index.json'), 'utf8'));

const SON = (id, categorie = 'divers', extra = {}) => ({ id, nom: `Son ${id}`, categorie, fichier: `sons/${id}.wav`, duree: 1, ...extra });

test('index : un son valide est gardé avec ses champs ; le fichier doit être relatif sous sons/', () => {
  const r = validerIndex([SON('bip', 'mignon', { mime: 'audio/wav', voix: '' })]);
  assert.equal(r.rejetes, 0);
  assert.equal(r.sons[0].id, 'bip');
  assert.equal(r.sons[0].categorie, 'mignon');
});

test('index : les chemins dangereux (schéma, .., absolu, autre dossier) sont rejetés', () => {
  const mauvais = [
    { ...SON('a'), fichier: 'https://evil.example/x.wav' },
    { ...SON('b'), fichier: 'sons/../secret.wav' },
    { ...SON('c'), fichier: '/etc/passwd' },
    { ...SON('d'), fichier: 'js/app.js' },
    { ...SON('e'), fichier: 'sons/x.exe' },
  ];
  const r = validerIndex(mauvais);
  assert.equal(r.sons.length, 0);
  assert.equal(r.rejetes, 5);
});

test('index : un identifiant mal formé ou en double est rejeté, le premier gagne', () => {
  const r = validerIndex([SON('ok'), SON('ok'), { ...SON('x y') }, { ...SON('-bad') }]);
  assert.equal(r.sons.length, 1);
  assert.equal(r.rejetes, 3);
});

test('index : une entrée abîmée ou un JSON qui n’est pas une liste ne plante pas', () => {
  assert.deepEqual(validerIndex(null), { sons: [], rejetes: 0 });
  assert.deepEqual(validerIndex({ sons: [] }), { sons: [], rejetes: 0 });
  const r = validerIndex([null, 42, 'texte', SON('bien')]);
  assert.equal(r.sons.length, 1);
});

test('index : la catégorie manquante devient « divers », la durée absente vaut 2 s', () => {
  const r = validerIndex([{ id: 'k', nom: 'K', fichier: 'sons/k.mp3' }]);
  assert.equal(r.sons[0].categorie, 'divers');
  assert.equal(r.sons[0].duree, 2);
});

test('sélection : un son connu se trouve par identifiant ; un identifiant inconnu donne null', () => {
  const sons = [SON('a'), SON('b')];
  assert.equal(choisirSon(sons, 'b').id, 'b');
  assert.equal(choisirSon(sons, 'inconnu'), null);
});

test('favoris : lus et écrits dans un stockage, tolérant absence de stockage, JSON abîmé et quota plein', () => {
  const memoire = new Map();
  const stock = { getItem: (k) => memoire.get(k) ?? null, setItem: (k, v) => memoire.set(k, v) };
  assert.deepEqual(lireFavoris(stock), []);
  ecrireFavoris(stock, ['bip', 'sirene', 'bip']);
  assert.deepEqual(lireFavoris(stock), ['bip', 'sirene']);
  assert.ok(memoire.has(CLE_FAVORIS));
  memoire.set(CLE_FAVORIS, '{pas du json');
  assert.deepEqual(lireFavoris(stock), []);
  const plein = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
  assert.equal(ecrireFavoris(plein, ['a']), false); // n’interrompt rien
  assert.deepEqual(lireFavoris(null), []);
});

test('favoris : un favori filtré hors format est ignoré à la lecture', () => {
  const stock = { getItem: () => JSON.stringify(['bon', '../mauvais', 7]) };
  assert.deepEqual(lireFavoris(stock), ['bon']);
});

test('favoris : basculer ajoute puis retire', () => {
  assert.deepEqual(basculerFavori([], 'a'), ['a']);
  assert.deepEqual(basculerFavori(['a', 'b'], 'a'), ['b']);
});

test('affichage : les favoris remontent en tête, puis les catégories dans l’ordre de l’index', () => {
  const sons = [SON('p1', 'police'), SON('m1', 'mignon'), SON('p2', 'police'), SON('m2', 'mignon')];
  const groupes = grouperSons(sons, ['m2']);
  assert.deepEqual(groupes.map((g) => g.categorie), ['Favoris', 'police', 'mignon']);
  assert.deepEqual(groupes[0].sons.map((s) => s.id), ['m2']);
  assert.deepEqual(groupes[2].sons.map((s) => s.id), ['m1', 'm2']);
  assert.deepEqual(grouperSons(sons, []).map((g) => g.categorie), ['police', 'mignon']);
});

test('raccourcis : les neuf premiers sons de l’ordre affiché ont les touches 1 à 9, un dixième n’en a pas', () => {
  const sons = Array.from({ length: 10 }, (_, i) => SON(`s${i}`, 'c'));
  const carte = raccourcis(sons, ['s9']);
  assert.equal(carte.get('1').id, 's9'); // favori d’abord
  assert.equal(carte.get('9').id, 's7');
  assert.equal(carte.has('0'), false);
  assert.equal(carte.size, 9);
  assert.equal(ordreAffichage(sons, ['s9'])[0].id, 's9');
});

test('déclenchement : un nouveau son coupe celui en cours, sauf « en plus »', () => {
  assert.deepEqual(decisionDeclenchement(null, false), { couper: false });
  assert.deepEqual(decisionDeclenchement('sirene', false), { couper: true });
  assert.deepEqual(decisionDeclenchement('sirene', true), { couper: false });
});

test('téléphone : un son inconnu (index plus ancien) n’est pas joué et ne plante pas', async () => {
  const faux = { assurer: () => ({ createGain: () => ({ gain: { value: 1 }, connect() {} }) }), gain: null };
  const lecteur = new LecteurSonsTel({ sortie: faux, fetchFn: async () => { throw new Error('ne doit pas être appelé'); } });
  lecteur.sons = [SON('connu')];
  assert.equal(await lecteur.jouer('inconnu'), false);
  lecteur.arreter(); // sans son en cours : rien à faire
  assert.equal(lecteur.idEnCours, null);
});

// --- Cohérence avec la banque réelle et le service worker -----------------------------------------------------

test('banque réelle : chaque son de sons/index.json est valide, son fichier existe, et il pèse moins de 300 Ko (les sons longs de la banque finale dépassent 150 Ko)', () => {
  const brut = lireIndexReel();
  const r = validerIndex(brut);
  assert.equal(r.rejetes, 0, 'aucune entrée du fichier réel ne doit être rejetée');
  assert.equal(r.sons.length, brut.length);
  for (const s of r.sons) {
    const chemin = join(RACINE, s.fichier);
    assert.ok(existsSync(chemin), `fichier manquant : ${s.fichier}`);
    assert.ok(statSync(chemin).size < 300 * 1024, `${s.fichier} dépasse 300 Ko`);
  }
});

test('service worker : chaque son de l’index est dans la liste de mise en cache (hors ligne)', () => {
  const sw = readFileSync(join(RACINE, 'sw.js'), 'utf8');
  const liste = new Set([...sw.matchAll(/'(sons\/[^']+)'/g)].map((m) => m[1]));
  for (const s of validerIndex(lireIndexReel()).sons) assert.ok(liste.has(s.fichier), `absent de sw.js : ${s.fichier}`);
  assert.ok(liste.has('sons/index.json'));
  assert.ok(sw.includes("'js/micro-pc.js'") && sw.includes("'js/sons-rover.js'"));
});

test('BanqueSonsPc : sans fetch injecté, utilise le fetch global sans erreur de liaison (Illegal invocation)', async () => {
  const avant = globalThis.fetch;
  // un faux fetch qui exige d'être appelé sur globalThis, comme le vrai fetch du navigateur
  globalThis.fetch = function (...a) {
    if (this !== globalThis && this !== undefined) throw new TypeError('Illegal invocation');
    return Promise.resolve({ ok: true, json: async () => [{ id: 'banane', nom: 'Banana', categorie: 'fun', fichier: 'sons/banane.mp3', duree: 2 }] });
  };
  try {
    const { BanqueSonsPc } = await import('../js/sons-rover.js');
    const b = new BanqueSonsPc();
    const sons = await b.charger();
    assert.equal(sons.length, 1);
  } finally {
    globalThis.fetch = avant;
  }
});
