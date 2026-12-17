// competition-score.js — feuille de score de la compétition : barème du cahier des charges (ESTIMATION), historique des
// tentatives (localStorage, toujours dans try/catch : l'appli marche sans), « meilleure des 3 », export JSON et CSV.
// Points pleins si la mesure au mètre ruban est dans la tolérance, 0 sinon. Chaque ligne du calcul est affichée.

export const CLE_HISTORIQUE = 'roveros.competition.essais';
export const CIBLE_DIST2_CM = 10; // cible de l'arrêt final (cm), tolérance ± 2 cm

const estNombre = (x) => typeof x === 'number' && Number.isFinite(x);
const cm = (x) => (estNombre(x) ? `${x.toFixed(1).replace('.', ',')} cm` : 'non saisi');
const sec = (x) => (estNombre(x) ? `${x.toFixed(1).replace('.', ',')} s` : 'non saisi');
const deg = (x) => (estNombre(x) ? `${x.toFixed(1).replace('.', ',')}°` : 'non saisi');
const metre = (x) => (estNombre(x) ? `${x.toFixed(2).replace('.', ',')} m` : 'non saisi');

/**
 * Critères qui rapportent des points. ok(s) et mesure(s) lisent la saisie s (valeurs en m, cm, s, degrés).
 * Une mesure absente (null) n'est jamais dans la tolérance.
 */
export const CRITERES = [
  { id: 'depart', libelle: 'Départ autonome', points: 5, cible: 'sans aide',
    mesure: (s) => (s.depart ? 'oui' : 'non'), ok: (s) => s.depart === true },
  { id: 'parcours', libelle: 'Parcours 3 m', points: 15, cible: '3,00 m ± 5 cm',
    mesure: (s) => metre(s.d), ok: (s) => estNombre(s.d) && Math.abs(s.d - 3) <= 0.05 },
  { id: 'deviation', libelle: 'Déviation latérale', points: 15, cible: '≤ 3 cm',
    mesure: (s) => cm(s.lat), ok: (s) => estNombre(s.lat) && Math.abs(s.lat) <= 3 },
  { id: 'depassement', libelle: 'Absence de dépassement', points: 10, cible: '≤ 3,02 m',
    mesure: (s) => metre(s.d), ok: (s) => estNombre(s.d) && s.d <= 3.02 },
  { id: 'arret10', libelle: 'Arrêt de 10 s', points: 10, cible: '10,0 à 11,0 s',
    mesure: (s) => sec(s.arret), ok: (s) => estNombre(s.arret) && s.arret >= 10 && s.arret <= 11 },
  { id: 'rotation', libelle: 'Rotation à gauche', points: 5, cible: '85° à 95°',
    mesure: (s) => deg(s.rotation), ok: (s) => estNombre(s.rotation) && Math.abs(s.rotation) >= 85 && Math.abs(s.rotation) <= 95 },
  { id: 'obstacle1', libelle: 'Détection du 1er obstacle', points: 10, cible: 'détecté',
    mesure: (s) => (s.obstacle1 ? 'oui' : 'non'), ok: (s) => s.obstacle1 === true },
  { id: 'arret30', libelle: 'Arrêt à 30 cm', points: 10, cible: '27 à 33 cm, jamais sous 25 cm',
    mesure: (s) => `${cm(s.dist1)} (plus près : ${cm(s.dist1min)})`,
    ok: (s) => estNombre(s.dist1) && s.dist1 >= 27 && s.dist1 <= 33 && estNombre(s.dist1min) && s.dist1min >= 25 },
  { id: 'demi_tour', libelle: 'Demi-tour', points: 5, cible: '175° à 185°',
    mesure: (s) => deg(s.demiTour), ok: (s) => estNombre(s.demiTour) && Math.abs(s.demiTour) >= 175 && Math.abs(s.demiTour) <= 185 },
  { id: 'obstacle2', libelle: 'Détection du 2e obstacle', points: 5, cible: 'détecté',
    mesure: (s) => (s.obstacle2 ? 'oui' : 'non'), ok: (s) => s.obstacle2 === true },
  { id: 'arret_final', libelle: 'Arrêt final', points: 10, cible: `${CIBLE_DIST2_CM} cm ± 2 cm`,
    mesure: (s) => cm(s.dist2), ok: (s) => estNombre(s.dist2) && Math.abs(s.dist2 - CIBLE_DIST2_CM) <= 2 },
];

/** Calcul complet. Renvoie { lignes, brut, total, echec } : chaque ligne a libellé, mesure, cible, points et ok. */
export function calculerScore(s = {}) {
  const lignes = CRITERES.map((c) => ({
    categorie: 'critere', id: c.id, libelle: c.libelle, cible: c.cible, mesure: c.mesure(s),
    ok: c.ok(s) === true, max: c.points, points: c.ok(s) === true ? c.points : 0,
  }));
  const criteres = lignes.reduce((somme, l) => somme + l.points, 0);
  const tousTenus = lignes.every((l) => l.ok);
  const rapide = tousTenus && estNombre(s.duree) && s.duree <= 60;
  lignes.push({ categorie: 'bonus', id: 'bonus_duree', libelle: 'Bonus : mission ≤ 60 s, tous les critères tenus',
    cible: '≤ 60 s', mesure: sec(s.duree), ok: rapide, max: 30, points: rapide ? 30 : 0 });
  lignes.push({ categorie: 'bonus', id: 'bonus_design', libelle: 'Bonus design (attribué par le jury)',
    cible: 'case cochée', mesure: s.design ? 'oui' : 'non', ok: s.design === true, max: 20, points: s.design ? 20 : 0 });
  const penalites = [
    { id: 'intervention', libelle: 'Intervention', points: -20, actif: s.intervention === true, mesure: s.intervention ? 'oui' : 'non' },
    { id: 'contact', libelle: 'Contact avec un obstacle', points: -15, actif: s.contact === true, mesure: s.contact ? 'oui' : 'non' },
    { id: 'depassement_point', libelle: 'Dépassement du point de 3 m', points: -10,
      actif: estNombre(s.d) && s.d > 3.02, mesure: metre(s.d) },
    { id: 'arret_court', libelle: 'Arrêt de moins de 10 s', points: -10,
      actif: estNombre(s.arret) && s.arret < 10, mesure: sec(s.arret) },
    { id: 'duree_longue', libelle: 'Mission de plus de 75 s', points: -50,
      actif: estNombre(s.duree) && s.duree > 75, mesure: sec(s.duree) },
  ];
  for (const p of penalites) {
    lignes.push({ categorie: 'penalite', id: p.id, libelle: p.libelle, cible: 'aucune', mesure: p.mesure,
      ok: !p.actif, max: 0, points: p.actif ? p.points : 0 });
  }
  const brut = lignes.reduce((somme, l) => somme + l.points, 0);
  const echec = s.echec === true;
  // Le total ne descend pas sous 0. Un échec (sortie de piste, collision dangereuse) vaut 0.
  const total = echec ? 0 : Math.max(0, brut);
  return { lignes, criteres, brut, total, echec };
}

/** Stockage sûr : localStorage peut être absent, bloqué ou plein. */
function stockageDefaut() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/** Historique des tentatives. Toujours tolérant : en cas d'erreur, liste vide. */
export function lireHistorique(stockage = stockageDefaut()) {
  try {
    const brut = stockage?.getItem(CLE_HISTORIQUE);
    const v = brut ? JSON.parse(brut) : [];
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

export function ecrireHistorique(liste, stockage = stockageDefaut()) {
  try { stockage?.setItem(CLE_HISTORIQUE, JSON.stringify(liste)); return true; } catch { return false; }
}

/** Ajoute une tentative (saisie + résultat du calcul). Renvoie la nouvelle liste ; ne modifie pas l'ancienne. */
export function ajouterEssai(liste, saisie, resultat, date = new Date()) {
  const id = liste.reduce((max, e) => Math.max(max, e.id ?? 0), 0) + 1;
  return [...liste, { id, date: date.toISOString(), saisie: { ...saisie }, resultat: { total: resultat.total, brut: resultat.brut, echec: resultat.echec, criteres: resultat.criteres, lignes: resultat.lignes.map((l) => ({ id: l.id, points: l.points, ok: l.ok })) } }];
}

/** Meilleure des 3 : le meilleur total parmi les 3 dernières tentatives (null s'il n'y en a aucune). */
export function meilleureDesTrois(liste) {
  const trois = liste.slice(-3);
  return trois.length ? Math.max(...trois.map((e) => e.resultat.total)) : null;
}

export function exporterJson(liste) {
  return JSON.stringify({ application: 'RoverOS', export: 'feuille de score (estimation)', essais: liste }, null, 2);
}

const COLONNES_CSV = [
  ['n', (e) => e.id], ['date', (e) => e.date], ['total', (e) => e.resultat.total], ['brut', (e) => e.resultat.brut],
  ['echec', (e) => (e.resultat.echec ? 1 : 0)], ['duree_s', (e) => e.saisie.duree], ['d_m', (e) => e.saisie.d],
  ['lat_cm', (e) => e.saisie.lat], ['arret_s', (e) => e.saisie.arret], ['rotation_deg', (e) => e.saisie.rotation],
  ['dist1_cm', (e) => e.saisie.dist1], ['dist1min_cm', (e) => e.saisie.dist1min], ['demi_tour_deg', (e) => e.saisie.demiTour],
  ['dist2_cm', (e) => e.saisie.dist2], ['depart', (e) => (e.saisie.depart ? 1 : 0)], ['obstacle1', (e) => (e.saisie.obstacle1 ? 1 : 0)],
  ['obstacle2', (e) => (e.saisie.obstacle2 ? 1 : 0)], ['contact', (e) => (e.saisie.contact ? 1 : 0)],
  ['intervention', (e) => (e.saisie.intervention ? 1 : 0)], ['sortie_piste', (e) => (e.saisie.echec ? 1 : 0)],
  ['design', (e) => (e.saisie.design ? 1 : 0)],
];

/** CSV pour tableur français : séparateur « ; », une tentative par ligne, valeurs vides si non saisies. */
export function exporterCsv(liste) {
  const valeur = (v) => (v === undefined || v === null || v === '' || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v));
  const lignes = [COLONNES_CSV.map(([nom]) => nom).join(';')];
  for (const e of liste) lignes.push(COLONNES_CSV.map(([, f]) => valeur(f(e))).join(';'));
  return lignes.join('\n');
}

/** Téléchargement d'un fichier texte (ou accès refusé : on prévient, sans planter). */
export function telechargerFichier(doc, nom, contenu, type) {
  const url = URL.createObjectURL(new Blob([contenu], { type }));
  const a = doc.createElement('a');
  a.href = url;
  a.download = nom;
  doc.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Interface de la feuille de score, dans le conteneur `racine` (onglet du dialogue compétition). */
export function monterFeuilleScore(racine, { competition, stockage = stockageDefaut(), telecharger = null, surMessage = () => {} }) {
  const doc = racine.ownerDocument;
  const telech = telecharger ?? ((nom, contenu, type) => telechargerFichier(doc, nom, contenu, type));
  racine.innerHTML = `
    <p class="aide">Barème du cahier des charges : <strong>estimation</strong>. Points pleins si la mesure au mètre ruban est dans la tolérance, 0 sinon. Les valeurs du rover sont indicatives (vérifiez au ruban).</p>
    <form class="cp-form" id="sc-form" autocomplete="off">
      <label>Parcours, distance au ruban (m)<input id="sc-d" type="number" inputmode="decimal" step="0.01"></label>
      <label>Déviation latérale (cm, + à droite)<input id="sc-lat" type="number" inputmode="decimal" step="0.1"></label>
      <label>Arrêt immobile (s)<input id="sc-arret" type="number" inputmode="decimal" step="0.1"></label>
      <label>Rotation à gauche (°)<input id="sc-rotation" type="number" inputmode="decimal" step="0.5"></label>
      <label>Arrêt 1er obstacle, distance finale (cm)<input id="sc-dist1" type="number" inputmode="decimal" step="0.5"></label>
      <label>Arrêt 1er obstacle, la plus courte pendant l’approche (cm)<input id="sc-dist1min" type="number" inputmode="decimal" step="0.5"></label>
      <label>Demi-tour (°)<input id="sc-demi" type="number" inputmode="decimal" step="0.5"></label>
      <label>Arrêt final, distance au 2e obstacle (cm)<input id="sc-dist2" type="number" inputmode="decimal" step="0.5"></label>
      <label>Durée de la mission (s, chronomètre de l’appli)<input id="sc-duree" type="number" inputmode="decimal" step="0.1"></label>
    </form>
    <fieldset class="cp-cases"><legend>Constats</legend>
      <label><input type="checkbox" id="sc-depart"> Départ autonome (+5)</label>
      <label><input type="checkbox" id="sc-obstacle1"> 1er obstacle détecté (+10)</label>
      <label><input type="checkbox" id="sc-obstacle2"> 2e obstacle détecté (+5)</label>
      <label><input type="checkbox" id="sc-contact"> Contact avec un obstacle (−15)</label>
      <label><input type="checkbox" id="sc-intervention"> Intervention (−20)</label>
      <label><input type="checkbox" id="sc-echec"> Sortie de piste ou collision dangereuse : tentative en échec</label>
      <label><input type="checkbox" id="sc-design"> Bonus design, attribué par le jury (+20)</label>
    </fieldset>
    <div class="rangee-boutons">
      <button type="button" class="bouton plein" id="sc-calculer">Calculer</button>
      <button type="button" class="bouton" id="sc-enregistrer">Enregistrer la tentative</button>
    </div>
    <table class="sc-table" id="sc-table"><caption class="aide">Calcul ligne par ligne (estimation)</caption></table>
    <p class="aide chiffres" id="sc-meilleure" role="status"></p>
    <ol class="sc-essais" id="sc-essais" aria-label="Tentatives enregistrées"></ol>
    <div class="rangee-boutons">
      <button type="button" class="bouton" id="sc-json">Exporter JSON</button>
      <button type="button" class="bouton" id="sc-csv">Exporter CSV</button>
      <button type="button" class="bouton danger-bouton" id="sc-effacer">Effacer l’historique</button>
    </div>`;
  const $ = (s) => racine.querySelector(s);
  const nombre = (id) => { const v = Number(String($(id).value).replace(',', '.')); return $(id).value.trim() === '' || !Number.isFinite(v) ? null : v; };
  let liste = lireHistorique(stockage);
  let dernier = null;

  const saisie = () => ({
    d: nombre('#sc-d'), lat: nombre('#sc-lat'), arret: nombre('#sc-arret'), rotation: nombre('#sc-rotation'),
    dist1: nombre('#sc-dist1'), dist1min: nombre('#sc-dist1min'), demiTour: nombre('#sc-demi'), dist2: nombre('#sc-dist2'),
    duree: nombre('#sc-duree'), depart: $('#sc-depart').checked, obstacle1: $('#sc-obstacle1').checked,
    obstacle2: $('#sc-obstacle2').checked, contact: $('#sc-contact').checked, intervention: $('#sc-intervention').checked,
    echec: $('#sc-echec').checked, design: $('#sc-design').checked,
  });

  const afficherCalcul = (r) => {
    const table = $('#sc-table');
    table.querySelectorAll('tbody, tr').forEach((n) => n.remove());
    const corps = doc.createElement('tbody');
    for (const l of r.lignes) {
      const tr = doc.createElement('tr');
      tr.className = l.categorie;
      const cellules = [l.libelle, l.mesure, l.cible, l.categorie === 'penalite' ? (l.points ? String(l.points) : '0') : `${l.points} / ${l.max}`];
      for (const texte of cellules) { const td = doc.createElement('td'); td.textContent = texte; tr.append(td); }
      corps.append(tr);
    }
    const pied = doc.createElement('tr');
    pied.className = 'total';
    const libelle = doc.createElement('td'); libelle.textContent = r.echec ? 'Total (tentative en échec)' : `Total (brut ${r.brut})`;
    const valeur = doc.createElement('td'); valeur.colSpan = 3; valeur.textContent = `${r.total} points (estimation)`;
    pied.append(libelle, valeur);
    corps.append(pied);
    table.append(corps);
  };

  const afficherHistorique = () => {
    const ol = $('#sc-essais');
    ol.textContent = '';
    liste.forEach((e) => {
      const li = doc.createElement('li');
      const date = new Date(e.date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
      li.textContent = `Tentative ${e.id} · ${date} · ${e.resultat.total} points${e.resultat.echec ? ' (échec)' : ''}`;
      ol.append(li);
    });
    const meilleure = meilleureDesTrois(liste);
    $('#sc-meilleure').textContent = meilleure === null ? 'Aucune tentative enregistrée.' : `Meilleure des 3 dernières tentatives : ${meilleure} points (estimation).`;
  };

  $('#sc-calculer').addEventListener('click', () => {
    dernier = calculerScore(saisie());
    afficherCalcul(dernier);
  });
  $('#sc-enregistrer').addEventListener('click', () => {
    const s = saisie();
    const r = calculerScore(s);
    liste = ajouterEssai(liste, s, r);
    ecrireHistorique(liste, stockage) || surMessage('Historique non sauvegardé (stockage indisponible) : exportez-le.');
    dernier = r;
    afficherCalcul(r);
    afficherHistorique();
  });
  $('#sc-json').addEventListener('click', () => telech(`feuille-score-${new Date().toISOString().slice(0, 10)}.json`, exporterJson(liste), 'application/json'));
  $('#sc-csv').addEventListener('click', () => telech(`feuille-score-${new Date().toISOString().slice(0, 10)}.csv`, exporterCsv(liste), 'text/csv'));
  $('#sc-effacer').addEventListener('click', () => {
    if (!globalThis.confirm?.('Effacer toutes les tentatives enregistrées ?')) return;
    liste = [];
    ecrireHistorique(liste, stockage);
    afficherHistorique();
  });

  /** Préremplit les repères (placeholder) et la durée, à partir de la mission de compétition. */
  let derniereMission;
  const repere = (mission) => {
    const m = mission?.mesures ?? {};
    const fixer = (id, texte) => { $(id).placeholder = texte; };
    fixer('#sc-d', m.ligne ? `rover : ${Number(m.ligne.d).toFixed(2)}` : '');
    fixer('#sc-arret', m.immobile ? `rover : ${Number(m.immobile.duree).toFixed(1)}` : '');
    fixer('#sc-rotation', m.rotation ? `rover : ${Number(m.rotation.a).toFixed(1)}` : '');
    fixer('#sc-demi', m.demi_tour ? `rover : ${Number(m.demi_tour.a).toFixed(1)}` : '');
    // Nouvelle mission (nouveau départ) : la durée et les constats repartent de la mission en cours
    if (mission && mission.depart !== derniereMission) {
      derniereMission = mission.depart;
      $('#sc-duree').value = '';
      $('#sc-intervention').checked = competition?.intervention === true;
    }
    if (mission?.fin && !$('#sc-duree').value) $('#sc-duree').value = (mission.duree(0) / 1000).toFixed(1);
  };
  afficherHistorique();
  return { repere, calculer: () => { dernier = calculerScore(saisie()); afficherCalcul(dernier); return dernier; }, lireHistorique: () => liste };
}
