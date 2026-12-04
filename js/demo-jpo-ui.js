// demo-jpo-ui.js — affichage de la Démo JPO : bandeau grand format et « mode public ».
// Aucune logique de déroulé ici (elle est dans demo-jpo.js). Les éléments sont passés en paramètre.

/** Écrit le texte seulement s'il change (évite de réveiller le lecteur d'écran à chaque tic). */
function poser(el, texte) {
  if (el && el.textContent !== texte) el.textContent = texte;
}

const duree = (s) => {
  const m = Math.floor(s / 60);
  const r = String(s % 60).padStart(2, '0');
  return m > 0 ? `${m} min ${r} s` : `${s} s`;
};

/** Met à jour le bandeau d'après la vue du séquenceur. `els` = { bandeau, titre, annonce, barre, temps, etape, pause, passer, arreter }. */
export function rendreBandeau(els, vue) {
  if (!els.bandeau) return;
  els.bandeau.hidden = !vue.actif;
  if (!vue.actif) return;
  poser(els.etape, `Étape ${vue.index + 1} sur ${vue.nombre}`);
  poser(els.titre, vue.enPause ? `En pause : ${vue.titre}` : vue.titre);
  poser(els.annonce, vue.annonce);
  els.barre.style.transform = `scaleX(${vue.progression.toFixed(3)})`;
  poser(els.temps, `Il reste ${duree(vue.tempsRestant)}`);
  poser(els.pause, vue.enPause ? 'Reprendre' : 'Pause');
  els.pause.setAttribute('aria-pressed', String(vue.enPause));
}

/** Mode public : masque la navigation et les réglages techniques, réversible (classe sur body). */
export function appliquerModePublic(on) {
  document.body.classList.toggle('jpo-public', Boolean(on));
}
