// competition-prep.js — atelier « Préparation (cahier §7) » : sept étapes à cocher, outils de réglage au sol
// (calibration automatique, correction du tpm au mètre ruban, sonar à 10 et 30 cm), réglages de mission et fiche de
// validation Markdown (preuve pour le jury). Les calculs sont purs ; l'état est gardé en localStorage (tolérant aux pannes).

import { analyserCles, analyserLigne } from './protocole.js';
import { telechargerFichier } from './competition-score.js';

export const CLE_PREP = 'roveros.competition.preparation';

/** Les sept étapes du cahier (§7). Les étapes 1, 2 et 5 partagent la calibration automatique. */
export const ETAPES_PREP = [
  { id: '1', titre: 'Sens des moteurs', consigne: 'Rover posé au sol : chaque roue avance quand on la commande vers l’avant.', outil: 'calibration' },
  { id: '2', titre: 'Sens des encodeurs', consigne: 'Les compteurs de roue augmentent dans le sens de la marche avant.', outil: 'calibration' },
  { id: '3', titre: 'Précision : 1 m puis 3 m', consigne: 'Test de précision à 1 m, puis à 3 m. Mesurez au mètre ruban, puis corrigez le tpm.', outil: 'precision' },
  { id: '4', titre: 'Cap et trajectoire', consigne: 'Ligne droite de 3 m : notez la déviation latérale et l’écart de cap mesurés.', outil: 'cap' },
  { id: '5', titre: 'Diamètre de roue et rotations', consigne: 'Rotations de 90° et 180° : vérifiez au rapporteur, puis relancez la calibration si l’écart est grand.', outil: 'calibration' },
  { id: '6', titre: 'Capteur sonar à 10 cm et 30 cm', consigne: 'Mur plat à 10 cm, puis à 30 cm : comparez la lecture du sonar au ruban.', outil: 'sonar' },
  { id: '7', titre: 'Arrêt d’urgence et délai maximal', consigne: 'En marche, déclenchez l’arrêt d’urgence : le rover doit s’arrêter aussitôt. Notez le délai.', outil: 'urgence' },
];

/** Tolérance indicative du sonar (cm) pour la comparaison au ruban. */
export const TOLERANCE_SONAR_CM = 3;

const positif = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0;

/** tpm_nouveau = tpm_actuel × d_rover / d_ruban (le rover a estimé d_rover, le ruban donne la vraie distance d_ruban). */
export function corrigerTpm({ tpmActuel, dRover, dRuban } = {}) {
  if (![tpmActuel, dRover, dRuban].every(positif)) return { ok: false, raison: 'tpm actuel, distance du rover et distance au ruban doivent être positifs' };
  const valeur = Math.round((tpmActuel * dRover) / dRuban);
  const ecartPct = ((dRover - dRuban) / dRuban) * 100;
  const alerte = Math.abs(ecartPct) > 20 ? 'écart de plus de 20 % : refaites la mesure (patinage possible)' : '';
  return { ok: true, valeur, ecartPct, alerte };
}

/** Médiane des n dernières mesures utiles (0 = rien vu, ignoré). null si aucune. */
export function medianeRecente(valeurs, n = 5) {
  const utiles = valeurs.filter(positif).slice(-n);
  if (!utiles.length) return null;
  const tri = [...utiles].sort((a, b) => a - b);
  const m = Math.floor(tri.length / 2);
  return tri.length % 2 ? tri[m] : (tri[m - 1] + tri[m]) / 2;
}

/** Sonar (cm) contre ruban (cm) : écart et verdict indicatif. */
export function comparerSonar(rubanCm, sonarCm, tolerance = TOLERANCE_SONAR_CM) {
  if (!positif(rubanCm) || !positif(sonarCm)) return { ok: null, ecart: null };
  const ecart = sonarCm - rubanCm;
  return { ok: Math.abs(ecart) <= tolerance, ecart };
}

/** « reglage NOM=valeur … » -> [{ nom, valeur }] ; autre ligne -> null. Le mot « enregistre » est ignoré. */
export function lireReglages(texte) {
  const m = /^reglage\s*(.*)$/.exec(String(texte ?? '').trim());
  if (!m) return null;
  return Object.entries(analyserCles(m[1])).map(([nom, valeur]) => ({ nom, valeur }));
}

const nombreTexte = (x, n = 2) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(n).replace('.', ',') : 'non saisi');
const oui = (b) => (b ? 'fait' : 'à faire');

/** Fiche de validation Markdown : une section par étape, les mesures, et les lignes de calibration reçues. */
export function ficheValidation(e, date = new Date()) {
  const etape = (id) => e.etapes?.[id] ?? { fait: false, note: '' };
  const lignes = [
    '# Fiche de validation : préparation de la compétition (cahier §7)', '',
    `Date : ${date.toLocaleString('fr-FR')}`, '',
  ];
  for (const s of ETAPES_PREP) {
    const x = etape(s.id);
    lignes.push(`## ${s.id}. ${s.titre}`, '', `- État : ${oui(x.fait)}`);
    if (x.note) lignes.push(`- Note : ${x.note}`);
    if (s.id === '3' && e.tpm) {
      lignes.push(`- tpm avant : ${e.tpm.avant ?? 'non lu'}`, `- Distance estimée par le rover : ${nombreTexte(e.tpm.dRover)} m`,
        `- Distance au mètre ruban : ${nombreTexte(e.tpm.dRuban)} m`, `- tpm corrigé : ${e.tpm.nouveau ?? 'non calculé'}`,
        `- Envoyé au rover : ${e.tpm.envoye ? 'oui' : 'non'}`);
    }
    if (s.id === '4' && e.cap) lignes.push(`- Déviation latérale : ${nombreTexte(e.cap.lateral * 100, 1)} cm`, `- Écart de cap : ${nombreTexte(e.cap.cap, 1)}°`);
    if (s.id === '7' && e.urgenceDelai) lignes.push(`- Délai d’arrêt observé : ${e.urgenceDelai} s`);
    if (s.id === '6' && e.sonar) {
      lignes.push(`- Ruban : ${nombreTexte(e.sonar.ruban, 0)} cm, sonar (médiane) : ${nombreTexte(e.sonar.mediane, 0)} cm, écart : ${nombreTexte(e.sonar.ecart, 0)} cm`);
    }
    lignes.push('');
  }
  if (e.calib?.length) lignes.push('## Calibration (lignes reçues du rover)', '', '```', ...e.calib, '```', '');
  return lignes.join('\n');
}

function stockageDefaut() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}
export function lirePreparation(stockage = stockageDefaut()) {
  try {
    const v = JSON.parse(stockage?.getItem(CLE_PREP) ?? 'null');
    return v && typeof v === 'object' ? v : { etapes: {} };
  } catch { return { etapes: {} }; }
}
export function ecrirePreparation(e, stockage = stockageDefaut()) {
  try { stockage?.setItem(CLE_PREP, JSON.stringify(e)); return true; } catch { return false; }
}

/**
 * Atelier dans le conteneur `racine`. Dépendances : competition (envoyer, abonner), sonar() -> cm ou null (état reçu),
 * precision() -> dernier bilan du test de précision ({ avance, lateral, cap, demande }), ouvrirPrecision().
 */
export function monterPreparation(racine, { competition, sonar = () => null, precision = () => null, ouvrirPrecision = () => {}, stockage = stockageDefaut(), telecharger = null, surMessage = () => {} }) {
  const doc = racine.ownerDocument;
  const telech = telecharger ?? ((nom, contenu, type) => telechargerFichier(doc, nom, contenu, type));
  const e = lirePreparation(stockage);
  e.etapes ??= {};
  e.calib ??= [];
  let reglagesLus = [];
  const sauver = () => ecrirePreparation(e, stockage);

  racine.innerHTML = `
    <p class="aide">Sept étapes du cahier §7, à faire au sol, rover posé. Chaque résultat est gardé et exportable en fiche de validation.</p>
    <ol class="cp-prep" id="pr-liste">${ETAPES_PREP.map((s) => `
      <li class="cp-prep-etape" data-id="${s.id}">
        <label class="cp-prep-titre"><input type="checkbox" data-fait="${s.id}"> <strong>${s.id}. ${s.titre}</strong></label>
        <p class="aide">${s.consigne}</p>
        ${s.outil === 'calibration' ? '<div class="rangee-boutons"><button type="button" class="bouton" data-action="calibrer">Calibration automatique</button></div>' : ''}
        ${s.outil === 'precision' ? `<div class="rangee-boutons"><button type="button" class="bouton" data-action="ouvrir">Ouvrir le test de précision</button><button type="button" class="bouton" data-action="lire-tpm">Lire le tpm</button></div>
          <p class="aide chiffres" id="pr-tpm-info"></p>
          <label>Distance au mètre ruban (m)<input id="pr-ruban" type="number" inputmode="decimal" step="0.01"></label>
          <div class="rangee-boutons"><button type="button" class="bouton" data-action="corriger">Calculer la correction</button><button type="button" class="bouton plein" data-action="envoyer-tpm">Envoyer au rover</button></div>
          <p class="aide chiffres" id="pr-tpm-resultat" role="status"></p>` : ''}
        ${s.outil === 'cap' ? `<p class="aide chiffres" id="pr-cap-info"></p><label>Note (cap, trajectoire)<input id="pr-cap-note" type="text"></label>` : ''}
        ${s.outil === 'sonar' ? `<div class="rangee-boutons"><button type="button" class="bouton" data-action="mesurer-sonar">Mesurer 5 s</button></div>
          <label>Distance au mètre ruban (cm)<input id="pr-sonar-ruban" type="number" inputmode="decimal" step="0.5"></label>
          <p class="aide chiffres" id="pr-sonar-resultat" role="status"></p>` : ''}
        ${s.outil === 'urgence' ? `<label>Délai d’arrêt observé (s)<input id="pr-urgence-delai" type="number" inputmode="decimal" step="0.1"></label>` : ''}
        ${s.outil === 'calibration' && s.id === '1' ? '<ul class="cp-calib" id="pr-calib" aria-label="Lignes de calibration reçues"></ul>' : ''}
        <label class="aide">Note<input type="text" data-note="${s.id}" placeholder="facultatif"></label>
      </li>`).join('')}
    </ol>
    <section class="cp-reglages" aria-labelledby="pr-reglages-titre">
      <h3 id="pr-reglages-titre">Réglages de mission</h3>
      <div class="rangee-boutons"><button type="button" class="bouton" data-action="lire-reglages">Lire les réglages</button></div>
      <ul class="cp-reglages-liste" id="pr-reglages" aria-label="Réglages du rover"></ul>
    </section>
    <div class="rangee-boutons"><button type="button" class="bouton plein" data-action="fiche">Exporter la fiche de validation</button></div>`;
  const $ = (s) => racine.querySelector(s);
  const fixerTexte = (id, texte) => { const el = $(id); if (el) el.textContent = texte; };

  const majEtapes = () => {
    for (const s of ETAPES_PREP) {
      const x = e.etapes[s.id] ?? { fait: false, note: '' };
      racine.querySelector(`[data-fait="${s.id}"]`).checked = x.fait === true;
      racine.querySelector(`[data-note="${s.id}"]`).value = x.note ?? '';
    }
  };
  const majCalib = () => {
    const ul = $('#pr-calib');
    if (!ul) return;
    ul.textContent = '';
    for (const l of e.calib.slice(-20)) { const li = doc.createElement('li'); li.textContent = l; ul.append(li); }
  };
  const majTpm = () => {
    fixerTexte('#pr-tpm-info', e.tpm?.avant !== undefined ? `tpm actuel du rover : ${e.tpm.avant}` : 'tpm actuel : non lu (bouton « Lire le tpm »)');
    if (e.tpm?.nouveau !== undefined) fixerTexte('#pr-tpm-resultat', `tpm corrigé : ${e.tpm.nouveau}${e.tpm.alerte ? ` · ${e.tpm.alerte}` : ''}${e.tpm.envoye ? ' · envoyé' : ''}`);
  };
  const majCap = () => {
    const p = precision();
    fixerTexte('#pr-cap-info', p ? `Dernier test : déviation ${nombreTexte(p.lateral * 100, 1)} cm, écart de cap ${nombreTexte(p.cap, 1)}°.` : 'Lancez d’abord le test de précision (étape 3) pour lire la déviation et le cap.');
    const note = $('#pr-cap-note');
    if (note && e.cap) note.value = e.cap.note ?? '';
  };
  const majReglages = () => {
    const ul = $('#pr-reglages');
    if (!ul) return;
    ul.textContent = '';
    for (const r of reglagesLus) {
      const li = doc.createElement('li');
      const nom = doc.createElement('span'); nom.textContent = r.nom;
      const champ = doc.createElement('input'); champ.type = 'text'; champ.value = String(r.valeur); champ.setAttribute('aria-label', `Valeur de ${r.nom}`);
      const bouton = doc.createElement('button'); bouton.type = 'button'; bouton.className = 'bouton'; bouton.textContent = 'Envoyer';
      bouton.addEventListener('click', () => {
        if (!competition.envoyer(`reglage ${r.nom} ${champ.value.trim()}`)) surMessage('Réglage non envoyé : liaison coupée ou arrêt d’urgence.');
      });
      li.append(nom, champ, bouton);
      ul.append(li);
    }
  };

  // Lignes du rover : calibration (calib …), tpm (p tpm …), réglages (reglage …).
  competition.abonner((t) => {
    if (t.startsWith('calib ')) { e.calib = [...e.calib, t].slice(-60); majCalib(); sauver(); return; }
    const l = analyserLigne(t);
    if (l.genre === 'param' && l.nom === 'tpm') { e.tpm = { ...(e.tpm ?? {}), avant: l.valeur }; majTpm(); sauver(); return; }
    if (/ enregistre$/.test(t)) return; // confirmation d’un réglage : la liste lue reste celle de la lecture
    const lus = lireReglages(t);
    if (lus && lus.length && t.includes('=')) {
      reglagesLus = lus;
      majReglages();
    }
  });

  racine.addEventListener('change', (ev) => {
    const id = ev.target.dataset.fait;
    if (id) { e.etapes[id] = { ...(e.etapes[id] ?? {}), fait: ev.target.checked }; sauver(); }
    const note = ev.target.dataset.note;
    if (note) { e.etapes[note] = { ...(e.etapes[note] ?? {}), note: ev.target.value }; sauver(); }
    if (ev.target.id === 'pr-cap-note' && e.cap) { e.cap.note = ev.target.value; sauver(); }
    if (ev.target.id === 'pr-urgence-delai') { e.urgenceDelai = ev.target.value; sauver(); }
  });

  racine.addEventListener('click', (ev) => {
    const action = ev.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    if (action === 'calibrer') {
      if (!competition.envoyer('mode calibrer')) surMessage('Calibration non lancée : liaison coupée ou arrêt d’urgence.');
    } else if (action === 'ouvrir') ouvrirPrecision();
    else if (action === 'lire-tpm') {
      if (!competition.envoyer('params')) surMessage('Lecture impossible : liaison coupée.');
    } else if (action === 'corriger') {
      const p = precision();
      const r = corrigerTpm({ tpmActuel: e.tpm?.avant, dRover: p?.avance, dRuban: Number(String($('#pr-ruban').value).replace(',', '.')) });
      if (!r.ok) { fixerTexte('#pr-tpm-resultat', `Correction impossible : ${r.raison}. Lisez le tpm et faites un test de précision d’abord.`); return; }
      e.tpm = { ...(e.tpm ?? {}), dRover: p.avance, dRuban: Number($('#pr-ruban').value.replace(',', '.')), nouveau: r.valeur, alerte: r.alerte, envoye: false };
      sauver(); majTpm();
    } else if (action === 'envoyer-tpm') {
      if (e.tpm?.nouveau === undefined) { surMessage('Calculez d’abord la correction.'); return; }
      if (competition.envoyer(`reglage tpm ${e.tpm.nouveau}`)) { e.tpm.envoye = true; sauver(); majTpm(); }
      else surMessage('Réglage non envoyé : liaison coupée ou arrêt d’urgence.');
    } else if (action === 'mesurer-sonar') {
      const mesures = [];
      const fin = Date.now() + 5000;
      const minuterie = setInterval(() => {
        const v = sonar();
        if (typeof v === 'number') mesures.push(v);
        if (Date.now() >= fin) {
          clearInterval(minuterie);
          const med = medianeRecente(mesures, 25);
          const ruban = Number($('#pr-sonar-ruban').value.replace(',', '.'));
          const c = comparerSonar(ruban, med);
          e.sonar = { ruban, mediane: med, ecart: c.ecart, ok: c.ok };
          sauver();
          fixerTexte('#pr-sonar-resultat', med === null ? 'Aucune lecture du sonar : vérifiez la liaison.'
            : `Sonar (médiane) ${nombreTexte(med, 0)} cm, ruban ${nombreTexte(ruban, 0)} cm : écart ${nombreTexte(c.ecart ?? NaN, 0)} cm — ${c.ok === null ? 'saisissez la distance au ruban' : c.ok ? 'dans la tolérance' : 'hors tolérance'}.`);
        }
      }, 200);
    } else if (action === 'lire-reglages') {
      if (!competition.envoyer('reglage')) surMessage('Lecture impossible : liaison coupée.');
    } else if (action === 'fiche') {
      telech(`fiche-validation-${new Date().toISOString().slice(0, 10)}.md`, ficheValidation(e, new Date()), 'text/markdown');
    }
  });

  majEtapes(); majCalib(); majTpm(); majCap(); majReglages();
  return { rafraichir: () => { majCap(); majTpm(); }, etat: () => e };
}
