// Câblage de l'interface voix (index.html, js/app.js, js/sons-rover.js) : lecture des fichiers, sans navigateur.
// Ce qui suit vérifie la structure et les appels ; le comportement réel (micro, son, écran) se vérifie sur le téléphone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const RACINE = join(dirname(fileURLToPath(import.meta.url)), '..');
const lire = (f) => readFileSync(join(RACINE, f), 'utf8');
const html = lire('index.html');
const app = lire('js/app.js');
const sons = lire('js/sons-rover.js');

/** Code sans commentaires de ligne : une mention dans un commentaire ne compte pas. */
const sansCommentaires = (src) => src.split('\n').map((l) => l.replace(/(^|\s)\/\/.*$/, '')).join('\n');

/** La balise ouvrante qui porte cet id, ou null. */
const balise = (id) => html.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? null;

test('menu : plus d’onglet Sons (menu de gauche, barre du bas, section)', () => {
  assert.equal(html.includes('data-vue="sons"'), false);
  assert.equal(html.includes('id="nav-sons"'), false);
  assert.equal(html.includes('id="vue-sons"'), false);
});

test('colonne vidéo : bouton HUD retiré, #hud-video conservé', () => {
  assert.equal(html.includes('id="video-hud"'), false);
  assert.ok(balise('hud-video'), '#hud-video doit rester');
});

test('colonne voix : 🎤 👂 🔊 🌙 sans texte, dans #outils-voix (visible sans caméra)', () => {
  const colonne = html.slice(html.indexOf('id="outils-voix"'), html.indexOf('id="video-fermer"'));
  for (const id of ['btn-parler', 'btn-ecouter', 'btn-sons', 'btn-ecran-tel']) {
    assert.ok(balise(id), `#${id} absent`);
    assert.ok(colonne.includes(`id="${id}"`), `#${id} hors de #outils-voix`);
  }
  assert.ok(html.includes('>🎤</button>'), '🎤 sans texte');
  assert.ok(html.includes('>👂</button>'), '👂 sans texte');
  assert.ok(html.includes('>🔊</button>'), '🔊 sans texte');
  assert.ok(html.includes('>🌙</button>'), '🌙 sans texte');
});

test('panneau des sons : présent, fermé par défaut, TIR, recul décoché, banque', () => {
  const p = balise('panneau-sons');
  assert.ok(p, '#panneau-sons absent');
  assert.match(p, /\bhidden\b/);
  assert.ok(balise('sons-tir'), '#sons-tir absent');
  assert.ok(balise('sons-recul'), '#sons-recul absent');
  assert.doesNotMatch(balise('sons-recul'), /\bchecked\b/);
  assert.ok(balise('sons-panneau'), '#sons-panneau absent');
  assert.ok(balise('sons-arreter'), '#sons-arreter absent');
});

test('relais : interrupteurs haut-parleur et micro retirés ; bannière « touchez l’écran » cachée par défaut', () => {
  assert.equal(html.includes('id="rl-haut"'), false);
  assert.equal(html.includes('id="rl-micro"'), false);
  assert.match(balise('rl-son'), /\bhidden\b/);
});

test('app.js : plus de référence aux anciens éléments (hors commentaires)', () => {
  const code = sansCommentaires(app);
  for (const mot of ['nav-sons', 'vue-sons', 'video-hud', '#rl-haut', "'#rl-micro'"]) {
    assert.equal(code.includes(mot), false, `${mot} encore référencé`);
  }
});

test('app.js : Échap d’urgence conservé', () => {
  assert.match(sansCommentaires(app), /ev\.key === 'Escape'[^\n]*declencherUrgence\(\)/);
});

test('app.js : 🎤 à trois états, mode de la parole mémorisé, touche M gardée hors champ de saisie', () => {
  const code = sansCommentaires(app);
  for (const classe of ['parler-pret', 'parler-parle', 'parler-impossible']) assert.ok(code.includes(classe), classe);
  assert.ok(code.includes('etatParler()'));
  assert.ok(code.includes('lireModeParole(') && code.includes('ecrireModeParole('));
  assert.ok(code.includes('ouvrirVoie()'), 'la voie audio doit s’ouvrir à la connexion');
  assert.ok(code.includes('toucheEditable(ev.target)'));
});

test('app.js : HUD désactivé par défaut, et #hud-video lu de façon sûre', () => {
  assert.match(app, /let hudAffiche = false;/);
  assert.match(app, /const hud = \$\('#hud-video'\);\s*\n\s*if \(hud\) hud\.hidden/);
});

test('app.js : le panneau des sons s’ouvre par 🔊 et se ferme par Échap (capture, sans bloquer l’urgence)', () => {
  const code = sansCommentaires(app);
  assert.ok(code.includes("$('#btn-sons')"));
  assert.match(code, /window\.addEventListener\('keydown', \(ev\) => \{\s*\n\s*if \(ev\.key !== 'Escape'[^\n]*\n[^]*?\}, true\);/);
});

test('sons-rover.js : les touches 1 à 9 ne se déclenchent pas dans un champ (toucheEditable importé)', () => {
  assert.match(sons, /import\s*\{[^}]*\btoucheEditable\b[^}]*\}\s*from\s*'\.\/micro-pc\.js'/);
  assert.match(sons, /if \(toucheEditable\(doc\.activeElement\)\) return;/);
});

test('fins de ligne : LF dans les fichiers de cette tâche', () => {
  for (const f of ['index.html', 'js/app.js', 'js/sons-rover.js', 'css/style.css', 'README.md', 'tests/interface-voix.test.js']) {
    assert.equal((lire(f).match(/\r\n/g) ?? []).length, 0, `${f} contient des CRLF`);
  }
});
