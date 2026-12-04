// Tests de l'écran noir du téléphone (js/ecran-noir.js) : horloge injectée, aucun DOM réel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  EcranNoir, DetecteurReveil, doitSeNoircir, raisonBlocage, raisonReveil, lireReglageAuto, ecrireReglageAuto,
  monterVoile, DELAI_AUTO_MS, CLE_AUTO,
} from '../js/ecran-noir.js';
import { encoderEcran, decoderEcran, T_ECRAN } from '../js/relais-regles.js';

const ctx = (extra = {}) => ({
  relayActif: true, roverConnecte: true, pcConnecte: true, urgence: false, reglageCamera: false,
  batterie: false, moteursEnPanne: false, ...extra,
});

function horloge() {
  const h = { t: 0, now: () => h.t };
  return h;
}

function stockage(casse = {}) {
  const m = new Map();
  return {
    getItem: (k) => { if (casse.get) throw new Error('bloqué'); return m.has(k) ? m.get(k) : null; },
    setItem: (k, v) => { if (casse.set) throw new Error('quota'); m.set(k, String(v)); },
    _m: m,
  };
}

// -- Réglage automatique : tolérant au stockage --

test('réglage automatique : activé par défaut, relu et écrit, sans jamais lever', () => {
  assert.equal(lireReglageAuto(null), true);
  assert.equal(lireReglageAuto(undefined), true);
  const s = stockage();
  assert.equal(lireReglageAuto(s), true);
  assert.equal(ecrireReglageAuto(s, false), true);
  assert.equal(s._m.get(CLE_AUTO), '0');
  assert.equal(lireReglageAuto(s), false);
  ecrireReglageAuto(s, true);
  assert.equal(lireReglageAuto(s), true);
});

test('réglage automatique : stockage qui lève une erreur → valeur par défaut, écriture signalée', () => {
  assert.equal(lireReglageAuto(stockage({ get: true })), true);
  assert.equal(ecrireReglageAuto(stockage({ set: true }), false), false);
});

// -- Blocages et décisions pures --

test('blocage : urgence, réglage caméra, mode local ; sinon aucun blocage', () => {
  assert.match(raisonBlocage({ urgence: true, reglageCamera: true, relayActif: false }), /urgence/);
  assert.match(raisonBlocage({ urgence: false, reglageCamera: true, relayActif: true }), /caméra/);
  assert.match(raisonBlocage({ urgence: false, reglageCamera: false, relayActif: false }), /manette locale/);
  assert.equal(raisonBlocage({ urgence: false, reglageCamera: false, relayActif: true }), null);
});

test('noir automatique : seulement en relais, rover connecté, 30 s d’inactivité, sans blocage, réglage actif', () => {
  const base = { auto: true, relayActif: true, roverConnecte: true, inactiviteMs: DELAI_AUTO_MS, urgence: false, reglageCamera: false };
  assert.equal(doitSeNoircir(base), true);
  assert.equal(doitSeNoircir({ ...base, inactiviteMs: DELAI_AUTO_MS - 1 }), false);
  assert.equal(doitSeNoircir({ ...base, auto: false }), false);
  assert.equal(doitSeNoircir({ ...base, roverConnecte: false }), false);
  assert.equal(doitSeNoircir({ ...base, relayActif: false }), false);
  assert.equal(doitSeNoircir({ ...base, urgence: true }), false);
  assert.equal(doitSeNoircir({ ...base, reglageCamera: true }), false);
});

test('réveil : chaque raison, et rien tant que les seuils ne sont pas franchis', () => {
  assert.equal(raisonReveil({}), null);
  assert.match(raisonReveil({ urgence: true }), /urgence/);
  assert.match(raisonReveil({ attention: true }), /attention/);
  assert.equal(raisonReveil({ perteRoverMs: 5000 }), null, 'exactement 5 s ne réveille pas');
  assert.match(raisonReveil({ perteRoverMs: 5001 }), /rover/);
  assert.match(raisonReveil({ pertePcMs: 5001 }), /PC/);
  assert.match(raisonReveil({ batterie: true }), /tension/);
  assert.match(raisonReveil({ moteursEnPanne: true }), /moteurs/);
});

// -- Geste volontaire --

test('appui long de 1,5 s : réveil pendant l’appui, et le relâcher ne compte pas de tap', () => {
  const d = new DetecteurReveil();
  d.appuyer(1000);
  assert.equal(d.tick(2499), null);
  assert.equal(d.tick(2500), 'reveil');
  assert.equal(d.relacher(2600), null);
});

test('appui entre 0,6 s et 1,5 s : ne fait rien (ni réveil, ni tap)', () => {
  const d = new DetecteurReveil();
  d.appuyer(1000);
  assert.equal(d.tick(2000), null);
  assert.equal(d.relacher(2000), null);
  // l'appui de 1 s n'a pas compté comme tap : il ne reste que deux taps brefs, pas trois
  d.appuyer(3000); d.relacher(3100);
  d.appuyer(3200); assert.equal(d.relacher(3300), null);
});

test('triple appui rapide (trois taps de moins de 600 ms dans 900 ms) : réveil', () => {
  const d = new DetecteurReveil();
  d.appuyer(1000); d.relacher(1100);
  d.appuyer(1300); d.relacher(1400);
  d.appuyer(1600);
  assert.equal(d.relacher(1700), 'reveil');
});

test('un tap simple ou des taps trop espacés ne réveillent pas', () => {
  const d = new DetecteurReveil();
  d.appuyer(0); assert.equal(d.relacher(100), null);
  d.appuyer(1100); d.relacher(1200);
  d.appuyer(2100); d.relacher(2200);
  d.appuyer(3100); assert.equal(d.relacher(3200), null, 'le premier tap est sorti de la fenêtre de 900 ms');
});

test('un tap de 700 ms ne compte pas dans le triple appui', () => {
  const d = new DetecteurReveil();
  d.appuyer(1000); d.relacher(1100);
  d.appuyer(1300); d.relacher(2000); // 700 ms : pas un tap
  d.appuyer(2100); assert.equal(d.relacher(2200), null);
});

// -- Écran noir : décisions, réveils, horloge injectée --

test('noir automatique après 30 s sans geste en relais avec rover connecté', () => {
  const h = horloge();
  const e = new EcranNoir({ horloge: h.now });
  e.tick(0, ctx()); // front montant de la connexion du rover : compte à rebours depuis là
  h.t = 29999; e.tick(h.t, ctx());
  assert.equal(e.noir, false);
  h.t = 30000; e.tick(h.t, ctx());
  assert.equal(e.noir, true);
  assert.match(e.motif, /30 s/);
});

test('les 30 s courent depuis la connexion du rover, pas depuis le démarrage', () => {
  const h = horloge();
  const e = new EcranNoir({ horloge: h.now });
  e.tick(0, ctx({ roverConnecte: false }));
  e.tick(10000, ctx()); // connexion à 10 s
  e.tick(39999, ctx()); assert.equal(e.noir, false);
  e.tick(40000, ctx()); assert.equal(e.noir, true);
});

test('un geste remet le compteur à zéro', () => {
  const h = horloge();
  const e = new EcranNoir({ horloge: h.now });
  e.tick(0, ctx());
  e.interaction(20000);
  e.tick(45000, ctx()); assert.equal(e.noir, false);
  e.tick(50000, ctx()); assert.equal(e.noir, true);
});

test('réglage automatique désactivé : jamais de noir automatique', () => {
  const h = horloge();
  const e = new EcranNoir({ horloge: h.now, auto: false });
  e.tick(0, ctx());
  e.tick(120000, ctx());
  assert.equal(e.noir, false);
  e.setAuto(true);
  e.tick(120000, ctx()); // le compteur courait déjà : l'inactivité est là
  assert.equal(e.noir, true);
});

test('blocages : urgence, réglage caméra, mode local empêchent le noir (bouton comme automatique)', () => {
  const h = horloge();
  const e = new EcranNoir({ horloge: h.now });
  assert.deepEqual(e.noircirDemande(ctx({ urgence: true })), { ok: false, raison: raisonBlocage({ urgence: true, reglageCamera: false, relayActif: true }) });
  assert.equal(e.noircirDemande(ctx({ reglageCamera: true })).ok, false);
  assert.equal(e.noircirDemande(ctx({ relayActif: false })).ok, false);
  assert.equal(e.noir, false);
  e.tick(0, ctx({ urgence: true }));
  e.tick(60000, ctx({ urgence: true }));
  assert.equal(e.noir, false, 'pas de noir automatique sous urgence');
  e.tick(70000, ctx({ reglageCamera: true }));
  assert.equal(e.noir, false, 'pas de noir automatique pendant un réglage caméra');
});

test('noircirDemande accepté hors blocage, et le motif est gardé', () => {
  const e = new EcranNoir({ horloge: () => 0 });
  assert.deepEqual(e.noircirDemande(ctx(), 'bouton du téléphone'), { ok: true, raison: null });
  assert.equal(e.noir, true);
  assert.equal(e.motif, 'bouton du téléphone');
});

test('un ordre « allumé » est toujours accepté, même sous urgence', () => {
  const e = new EcranNoir({ horloge: () => 0 });
  e.noircirDemande(ctx(), 'bouton');
  e.allumerDemande('ordre du PC');
  assert.equal(e.noir, false);
  e.noircir('test', 0);
  e.allumerDemande('ordre du PC');
  assert.equal(e.noir, false, 'l’ordre « allumé » est appliqué sans condition');
});

test('réveil automatique : urgence, attention, liaisons perdues, batterie, pilote en panne', () => {
  const cas = [
    [{ urgence: true }, /urgence/],
    [{ batterie: true }, /tension/],
    [{ moteursEnPanne: true }, /moteurs/],
  ];
  for (const [extra, motif] of cas) {
    const e = new EcranNoir({ horloge: () => 0 });
    e.noircirDemande(ctx(), 'test', 0);
    e.tick(1000, ctx(extra));
    assert.equal(e.noir, false, JSON.stringify(extra));
    assert.match(e.motif, motif);
  }
  const e = new EcranNoir({ horloge: () => 0 });
  e.noircirDemande(ctx(), 'test', 0);
  e.attention();
  e.tick(1000, ctx());
  assert.equal(e.noir, false);
  assert.match(e.motif, /attention/);
});

test('perte du rover : réveil seulement après plus de 5 s, pas avant', () => {
  const e = new EcranNoir({ horloge: () => 0 });
  e.noircirDemande(ctx(), 'test', 0);
  e.tick(1000, ctx({ roverConnecte: false }));
  e.tick(6000, ctx({ roverConnecte: false }));
  assert.equal(e.noir, true, '5 s exactement : toujours voilé');
  e.tick(6001, ctx({ roverConnecte: false }));
  assert.equal(e.noir, false);
  assert.match(e.motif, /rover/);
});

test('perte du rover courte puis retour : pas de réveil', () => {
  const e = new EcranNoir({ horloge: () => 0 });
  e.noircirDemande(ctx(), 'test', 0);
  e.tick(1000, ctx({ roverConnecte: false }));
  e.tick(3000, ctx());
  e.tick(20000, ctx({ roverConnecte: false }));
  assert.equal(e.noir, true, 'la perte repart de zéro à chaque coupure');
});

test('perte du PC : réveil après plus de 5 s, seulement si le PC avait été vu', () => {
  const vu = new EcranNoir({ horloge: () => 0 });
  vu.tick(0, ctx());
  vu.noircirDemande(ctx(), 'test', 0);
  vu.tick(1000, ctx({ pcConnecte: false }));
  vu.tick(6001, ctx({ pcConnecte: false }));
  assert.equal(vu.noir, false);
  assert.match(vu.motif, /PC/);

  const jamais = new EcranNoir({ horloge: () => 0 });
  jamais.noircirDemande(ctx(), 'test', 0);
  jamais.tick(10000, ctx({ pcConnecte: false }));
  assert.equal(jamais.noir, true, 'un PC jamais vu ne réveille pas');
});

test('une demande d’attention faite écran allumé ne réveille pas un noir plus tardif', () => {
  const e = new EcranNoir({ horloge: () => 0 });
  e.attention(); // demande faite pendant que l'écran est allumé
  e.tick(1000, ctx());
  e.noircirDemande(ctx(), 'test', 1000);
  e.tick(2000, ctx());
  assert.equal(e.noir, true, 'l’attention ancienne ne réveille pas un noir plus tardif');
});

test('après un réveil, pas de nouveau noir dans les 30 s qui suivent', () => {
  const h = horloge();
  const e = new EcranNoir({ horloge: h.now });
  e.tick(0, ctx());
  e.noircirDemande(ctx(), 'test', 0);
  h.t = 50000; e.allumerDemande('ordre du PC', h.t);
  h.t = 60000; e.tick(h.t, ctx());
  assert.equal(e.noir, false);
  h.t = 80000; e.tick(h.t, ctx());
  assert.equal(e.noir, true);
});

test('le voile ne se retire pas tout seul sans raison, même après des heures', () => {
  const e = new EcranNoir({ horloge: () => 0 });
  e.noircirDemande(ctx(), 'test', 0);
  for (let t = 1000; t <= 3600000; t += 10000) e.tick(t, ctx());
  assert.equal(e.noir, true);
});

test('un appui simple sur le voile ne réveille pas ; un appui long oui', () => {
  const h = horloge();
  const e = new EcranNoir({ horloge: h.now });
  e.noircirDemande(ctx(), 'test', 0);
  e.appuyer(1000); e.relacher(1100);
  e.tick(1100, ctx());
  assert.equal(e.noir, true, 'tap simple : rien');
  e.appuyer(5000);
  e.tick(6500, ctx());
  assert.equal(e.noir, false, 'appui long de 1,5 s : réveil');
});

test('évènements « change » émis à chaque bascule, avec le motif', () => {
  const e = new EcranNoir({ horloge: () => 0 });
  const vus = [];
  e.addEventListener('change', (ev) => vus.push(ev.detail));
  e.noircirDemande(ctx(), 'bouton', 0);
  e.noircirDemande(ctx(), 'bouton', 0); // déjà noir : pas d'évènement
  e.allumerDemande('ordre du PC');
  assert.deepEqual(vus, [{ noir: true, motif: 'bouton' }, { noir: false, motif: 'ordre du PC' }]);
});

// -- Trame T_ECRAN : ordre du PC --

test('trame T_ECRAN : encodage et décodage du noir et de l’allumé', () => {
  assert.equal(T_ECRAN, 0xf8);
  assert.deepEqual(Array.from(encoderEcran(true)), [0xf8, 1]);
  assert.deepEqual(Array.from(encoderEcran(false)), [0xf8, 0]);
  assert.deepEqual(decoderEcran(Uint8Array.of(0xf8, 1)), { noir: true });
  assert.deepEqual(decoderEcran(Uint8Array.of(0xf8, 0)), { noir: false });
  assert.equal(decoderEcran(Uint8Array.of(0xf6, 1)), null, 'autre type');
  assert.equal(decoderEcran(Uint8Array.of(0xf8)), null, 'trame trop courte');
  assert.equal(decoderEcran(null), null);
});

// -- Voile DOM (faux DOM minimal) --

function fauxDom() {
  const cree = () => ({
    hidden: false, className: '', textContent: '', attributes: {},
    setAttribute(k, v) { this.attributes[k] = v; },
    appendChild() {},
    addEventListener() {},
    classList: { add() {}, remove() {} },
  });
  const body = { items: [], append(...els) { this.items.push(...els); } };
  return { createElement: cree, body };
}

test('bandeau « Micro actif » : visible au-dessus du voile quand le micro envoie, caché sinon', () => {
  const dom = fauxDom();
  const v = monterVoile(dom);
  assert.equal(v.voile.hidden, true, 'pas de voile au départ');
  assert.equal(v.bandeau.hidden, true);
  v.afficher(true, { microActif: true });
  assert.equal(v.voile.hidden, false);
  assert.equal(v.bandeau.hidden, false, 'le bandeau reste visible sous le voile');
  v.afficher(true, { microActif: false });
  assert.equal(v.bandeau.hidden, true);
  v.afficher(false);
  assert.equal(v.voile.hidden, true);
});

test('le service worker met en cache le module de l’écran noir et celui du recul', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.match(sw, /'js\/ecran-noir\.js'/);
  assert.match(sw, /'js\/recul-tir\.js'/);
});

test('point d’état : classe selon la couleur demandée', () => {
  const dom = fauxDom();
  const v = monterVoile(dom);
  v.afficher(true, { couleur: 'alerte' });
  assert.equal(v.point.className, 'ecran-point alerte');
  v.afficher(false);
  assert.equal(v.voile.hidden, true);
});
