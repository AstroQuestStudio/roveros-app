// HUD vidéo : formatage et seuils des instruments (distance, vitesse, tension, cap, réseau, qualité vidéo).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SEUILS, distanceDevant, couleurDistance, proximite, formaterDistance, formaterVitesse,
  etatTension, formaterCap, niveauReseau, formaterReseau, libelleVideo, composerHud,
} from '../js/hud-video.js';

const base = { cap: 0, tension: 7.4, vitesse: 0, sonar: 0, libre: 255, tete: 0, flags: {}, capSature: false };

test('distance devant : libre d\'abord, 255 = non regardée, sonar en repli seulement tête droite', () => {
  assert.equal(distanceDevant({ ...base, libre: 84 }), 84);
  assert.equal(distanceDevant({ ...base, libre: 255, sonar: 120, tete: 10 }), 120, 'tête droite : sonar utilisé');
  assert.equal(distanceDevant({ ...base, libre: 255, sonar: 120, tete: 45 }), null, 'tête de côté : pas « devant »');
  assert.equal(distanceDevant({ ...base, libre: 255, sonar: 0, tete: 0 }), null, 'sonar 0 = pas de mesure, jamais 0 cm');
  assert.equal(distanceDevant({ ...base, libre: 255, sonar: 255, tete: 0 }), 255, '255 = 2,5 m ou plus');
  assert.equal(distanceDevant(null), null);
});

test('jauge : couleur vert / orange / rouge selon la proximité', () => {
  assert.equal(couleurDistance(200), 'vert');
  assert.equal(couleurDistance(SEUILS.distanceOrange), 'vert', 'à 60 cm : pas encore orange');
  assert.equal(couleurDistance(59), 'orange');
  assert.equal(couleurDistance(SEUILS.distanceRouge), 'orange', 'à 30 cm : pas encore rouge');
  assert.equal(couleurDistance(29), 'rouge');
  assert.equal(couleurDistance(null), 'inconnue');
  assert.equal(proximite(null), 0);
  assert.equal(proximite(0), 1, 'collé : jauge pleine');
  assert.equal(proximite(250), 0, 'loin : jauge vide');
  assert.equal(formaterDistance(84), '84 cm');
  assert.equal(formaterDistance(255), '2,5 m ou plus');
  assert.equal(formaterDistance(null), '—');
});

test('vitesse : cm/s en m/s avec virgule', () => {
  assert.equal(formaterVitesse(35), '0,35 m/s');
  assert.equal(formaterVitesse(120), '1,20 m/s');
  assert.equal(formaterVitesse(NaN), '— m/s');
});

test('tension : avertissement sous 6,2 V, rouge sous 5,6 V ou batterie faible, inconnue si 0', () => {
  assert.deepEqual(etatTension(7.4), { texte: '7,4 V', niveau: 'ok' });
  assert.equal(etatTension(6.2).niveau, 'ok', 'exactement 6,2 V : pas d\'avertissement');
  assert.equal(etatTension(6.1).niveau, 'alerte');
  assert.equal(etatTension(5.6).niveau, 'alerte', 'exactement 5,6 V : encore ambre');
  assert.equal(etatTension(5.5).niveau, 'danger');
  assert.equal(etatTension(7.4, true).niveau, 'danger', 'drapeau batterie : rouge même à 7,4 V');
  assert.deepEqual(etatTension(0), { texte: '— V', niveau: 'inconnu' });
  assert.deepEqual(etatTension(undefined), { texte: '— V', niveau: 'inconnu' });
});

test('cap : entre −180° et 180°, aiguille figée si saturé', () => {
  assert.deepEqual(formaterCap(90), { texte: '90°', angle: 90 });
  assert.equal(formaterCap(270).texte, '-90°');
  assert.deepEqual(formaterCap(45, true), { texte: '?°', angle: null });
  assert.deepEqual(formaterCap(undefined), { texte: '?°', angle: null });
});

test('réseau : voyant orange au-delà de 120 ms, rouge au-delà de 250 ms (bornes strictes)', () => {
  assert.equal(niveauReseau(120), 'ok');
  assert.equal(niveauReseau(121), 'alerte');
  assert.equal(niveauReseau(250), 'alerte');
  assert.equal(niveauReseau(251), 'danger');
  assert.equal(niveauReseau(null), 'inconnu');
  assert.equal(niveauReseau(40, true), 'danger', 'sans réponse : rouge même si la dernière mesure était bonne');
  assert.equal(formaterReseau(42), '42 ms');
  assert.equal(formaterReseau(null), '— ms');
  assert.equal(formaterReseau(null, true), 'sans réponse');
});

test('qualité vidéo : « 720p · 60 i/s · 3,5 Mbit/s », morceaux inconnus omis', () => {
  assert.equal(libelleVideo({ hauteur: 720, ips: 59.6, mbit: 3.46 }), '720p · 60 i/s · 3,5 Mbit/s');
  assert.equal(libelleVideo({ hauteur: 1080 }), '1080p');
  assert.equal(libelleVideo({}), '—');
});

test('composerHud : télémétrie vieille de plus de 2,5 s grisée, jamais une valeur figée', () => {
  const etat = { ...base, libre: 84, vitesse: 35, tension: 7.1, cap: 90, flags: {} };
  const frais = composerHud({ etat, tEtat: 1000, maintenant: 2000, ms: 42, video: { hauteur: 720, ips: 60, mbit: 3.5 }, ligne: { texte: 'Prêt à rouler', niveau: 'ok' } });
  assert.equal(frais.distance.texte, '84 cm');
  assert.equal(frais.distance.couleur, 'vert');
  assert.equal(frais.vitesse, '0,35 m/s');
  assert.equal(frais.tension.texte, '7,1 V');
  assert.equal(frais.cap.texte, '90°');
  assert.equal(frais.reseau.niveau, 'ok');
  assert.equal(frais.video, '720p · 60 i/s · 3,5 Mbit/s');
  assert.deepEqual(frais.etat, { texte: 'Prêt à rouler', niveau: 'ok' });

  const vieux = composerHud({ etat, tEtat: 1000, maintenant: 3600, ms: 42, ligne: { texte: 'Plus de nouvelles du rover depuis 3 s', niveau: 'alerte' } });
  assert.equal(vieux.distance.texte, '—');
  assert.equal(vieux.distance.couleur, 'inconnue');
  assert.equal(vieux.vitesse, '— m/s');
  assert.equal(vieux.tension.niveau, 'inconnu');
  assert.equal(vieux.cap.angle, null);
  assert.equal(vieux.etat.niveau, 'alerte', 'la ligne d\'état du diagnostic reste la référence');
});

test('composerHud : sans trame du tout, rien de chiffré', () => {
  const m = composerHud({ etat: null, tEtat: null, maintenant: 500, ms: null, ligne: null });
  assert.equal(m.distance.texte, '—');
  assert.equal(m.reseau.niveau, 'inconnu');
  assert.deepEqual(m.etat, { texte: 'En attente du rover…', niveau: 'neutre' });
});
