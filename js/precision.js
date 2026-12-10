// precision.js — test de précision : « X mètres en T secondes », en ligne droite, en boucle fermée sur l'odométrie du rover.
// Le mouvement passe par le pilote (manettes.js, source « precision »), donc soumis aux mêmes sécurités (arrêt d'urgence,
// liaison, lissage). Le contrôleur est pur (horloge et mesures injectées) : les tests avancent le temps à la main.
//
//   consigne de position  s*(τ) = d · τ / T          (vitesse constante v = d / T)
//   commande avant        v_cmd = v + KP · (s* − s)   (suivi de la trajectoire dans le temps, pas seulement la vitesse)
//   arrêt                 dès que s ≥ d − v · AVANCE  (AVANCE compense la latence liaison + freinage)
// s = avance mesurée le long du cap de départ (x, y en mm et cap en degrés viennent de l'estimation du rover).

export const PRECISION = {
  KP: 1.2, // 1/s : rattrape l'écart de position en ~1 s
  AVANCE_S: 0.18, // arrêt anticipé : latence BLE + freinage
  TIMEOUT_S: 3, // au-delà de T + 3 s sans arriver : arrêt
  INFO_MAX_MS: 1000, // au-delà, la mesure du rover est trop vieille
  D_MAX: 10, // m
  T_MAX: 120, // s
  V_MAX_FRACTION: 0.95, // vitesse demandée au plus 95 % de la vitesse max
  RECUL_MAX: 0.08, // m : si le rover recule de plus que cela, les moteurs sont à l'envers (ou autre souci) : arrêt
  LATERAL_MAX: 0.4, // m : dérive latérale qui ne permet plus de parler de ligne droite : arrêt
  CAP_MAX: 25, // degrés : le rover a tourné : arrêt
};

/** Contrôle des entrées : renvoie { ok, d, t, v } ou { ok: false, raison }. */
export function verifierDemande(distance, duree, vmax) {
  const d = Number(distance);
  const t = Number(duree);
  if (!(d > 0) || !(t > 0)) return { ok: false, raison: 'distance et durée doivent être positives' };
  if (d > PRECISION.D_MAX) return { ok: false, raison: `distance max ${PRECISION.D_MAX} m` };
  if (t > PRECISION.T_MAX) return { ok: false, raison: `durée max ${PRECISION.T_MAX} s` };
  const v = d / t;
  const plafond = Math.max(0.05, Number(vmax) || 0.05) * PRECISION.V_MAX_FRACTION;
  if (v > plafond) return { ok: false, raison: `vitesse ${v.toFixed(2)} m/s trop élevée (max ${plafond.toFixed(2)} m/s avec le cran actuel)` };
  return { ok: true, d, t, v };
}

/** Avance (m) le long du cap de départ, et écart latéral (m, + = à droite). Cap : 0 = axe y, horaire +. */
export function projeter(depart, mesure) {
  const c = (depart.cap * Math.PI) / 180;
  const dx = (mesure.x - depart.x) / 1000;
  const dy = (mesure.y - depart.y) / 1000;
  return { s: dx * Math.sin(c) + dy * Math.cos(c), lat: dx * Math.cos(c) - dy * Math.sin(c) };
}

export class EssaiPrecision {
  /** `mesurer()` → { x, y, cap, t } (mm, mm, deg, ms de réception) ou null. `appliquer(yFraction)` → pilote. */
  constructor({ horloge = () => performance.now(), mesurer, appliquer, garde = () => null, vmax = () => 0.45, surFin = () => {} } = {}) {
    Object.assign(this, { horloge, mesurer, appliquer, garde, vmax, surFin });
    this.actif = false;
    this.derniere = null;
  }

  demarrer(distance, duree) {
    if (this.actif) return { ok: false, raison: 'essai déjà en cours' };
    const dem = verifierDemande(distance, duree, this.vmax());
    if (!dem.ok) return dem;
    const refus = this.garde();
    if (refus) return { ok: false, raison: refus };
    const m = this.mesurer();
    if (!m || !(this.horloge() - m.t <= PRECISION.INFO_MAX_MS)) return { ok: false, raison: 'pas de mesure récente de position du rover (mode léger ou liaison coupée)' };
    Object.assign(this, { actif: true, d: dem.d, T: dem.t, v: dem.v, depart: m, t0: this.horloge(), dernierY: null, derniere: null });
    return { ok: true, v: dem.v };
  }

  _fin(raison, mesure) {
    this.actif = false;
    this._envoyer(0);
    const m = mesure ?? this.mesurer();
    const p = m ? projeter(this.depart, m) : { s: NaN, lat: NaN };
    const rapport = {
      raison, demande: { d: this.d, t: this.T }, duree: (this.horloge() - this.t0) / 1000,
      avance: p.s, lateral: p.lat, cap: m ? m.cap - this.depart.cap : NaN, erreur: p.s - this.d,
    };
    this.derniere = rapport;
    this.surFin(rapport);
    return rapport;
  }

  _envoyer(y) {
    const v = Math.round(y * 1000) / 1000;
    if (v !== this.dernierY) { this.dernierY = v; this.appliquer(v); }
  }

  annuler(raison = 'annulé') { if (this.actif) this._fin(raison); }

  /** À appeler toutes les ~50 ms. */
  tick() {
    if (!this.actif) return;
    const tau = (this.horloge() - this.t0) / 1000;
    const refus = this.garde();
    if (refus) { this._fin(refus); return; }
    const m = this.mesurer();
    if (!m || !(this.horloge() - m.t <= PRECISION.INFO_MAX_MS)) { this._fin('mesure du rover perdue'); return; }
    const { s, lat } = projeter(this.depart, m);
    if (s < -PRECISION.RECUL_MAX) { this._fin('le rover recule : sens des moteurs inversé ?', m); return; }
    if (Math.abs(lat) > PRECISION.LATERAL_MAX) { this._fin('dérive latérale trop grande', m); return; }
    if (Math.abs(m.cap - this.depart.cap) > PRECISION.CAP_MAX) { this._fin('le rover a tourné', m); return; }
    if (s >= this.d - this.v * PRECISION.AVANCE_S) { this._fin('arrivé', m); return; }
    if (tau > this.T + PRECISION.TIMEOUT_S) { this._fin('délai dépassé', m); return; }
    const cible = this.d * Math.min(1, tau / this.T);
    const vCmd = Math.max(0, Math.min(this.vmax() * PRECISION.V_MAX_FRACTION, this.v + PRECISION.KP * (cible - s)));
    this._envoyer(vCmd / this.vmax());
  }
}

/** Texte du bilan, pour l'écran et les notes. */
export function texteBilan(r) {
  const f = (x, n) => (Number.isFinite(x) ? x.toFixed(n) : '?');
  return `${r.raison} · mesuré ${f(r.avance, 3)} m sur ${r.demande.d} m demandés (écart ${f(r.erreur * 100, 1)} cm) en ${f(r.duree, 2)} s sur ${r.demande.t} s `
    + `· dérive latérale ${f(r.lateral * 100, 1)} cm · cap ${f(r.cap, 1)}°. Mesure d'après l'estimation du rover : vérifie au mètre ruban.`;
}

/** Interface : bouton flottant 📏 + feuille « distance / durée ». Construit son propre DOM. */
export function monterPrecision(doc, { essai, ancre, surMessage = () => {} }) {
  const dlg = doc.createElement('dialog');
  dlg.className = 'feuille';
  dlg.id = 'dlg-precision';
  dlg.innerHTML = `
    <div class="feuille-tete"><h2>Test de précision</h2><button type="button" class="bouton" id="pr-fermer">Fermer</button></div>
    <p class="aide">Ligne droite à vitesse constante : le rover avance de la distance demandée en la durée demandée, en boucle fermée sur sa propre mesure de position (sans sonar).</p>
    <label>Distance (m) <input id="pr-d" type="number" inputmode="decimal" step="0.05" min="0.1" max="${PRECISION.D_MAX}" value="2"></label>
    <label>Durée (s) <input id="pr-t" type="number" inputmode="decimal" step="0.5" min="0.5" max="${PRECISION.T_MAX}" value="8"></label>
    <p class="aide chiffres" id="pr-v"></p>
    <div class="rangee-boutons"><button type="button" class="bouton plein" id="pr-go">Lancer</button><button type="button" class="bouton" id="pr-stop">Arrêter</button></div>
    <p class="aide chiffres" id="pr-bilan" role="status"></p>`;
  doc.body.append(dlg);
  const $ = (s) => dlg.querySelector(s);
  const maj = () => { const v = Number($('#pr-d').value) / Number($('#pr-t').value); $('#pr-v').textContent = Number.isFinite(v) ? `Vitesse : ${v.toFixed(3)} m/s` : ''; };
  $('#pr-d').addEventListener('input', maj); $('#pr-t').addEventListener('input', maj); maj();
  $('#pr-fermer').addEventListener('click', () => dlg.close());
  $('#pr-stop').addEventListener('click', () => essai.annuler('arrêt demandé'));
  $('#pr-go').addEventListener('click', () => {
    const r = essai.demarrer($('#pr-d').value, $('#pr-t').value);
    $('#pr-bilan').textContent = r.ok ? `En route à ${r.v.toFixed(3)} m/s…` : `Refusé : ${r.raison}`;
    if (!r.ok) surMessage(`Précision refusée : ${r.raison}`);
  });
  const prev = essai.surFin;
  essai.surFin = (r) => { prev(r); $('#pr-bilan').textContent = texteBilan(r); };
  const bouton = doc.createElement('button');
  bouton.type = 'button'; bouton.id = 'btn-precision'; bouton.textContent = '📏';
  bouton.title = 'Test de précision : X m en T s'; bouton.setAttribute('aria-label', 'Test de précision');
  bouton.addEventListener('click', () => dlg.showModal());
  ancre.after(bouton);
  return { dlg, bouton };
}
