// Volume de la voix sur le téléphone, diagnostic du « voir 0 » (js/micro-pc.js, js/sons-rover.js). Fonctions pures, signaux
// synthétiques et faux AudioContext : pas de vrai micro, ni de navigateur, ni de téléphone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  diagnosticVoix, resumeQualite, VOLUME_VOIX_DEFAUT, GAIN_LECTURE_VOIX, gainLectureVoix, SortieAudio,
  ControleurMicroPc, AlerteNiveau, etatBoutonParler, contraintesMicro, lireMicro, ecrireMicro,
} from '../js/micro-pc.js';
import { LecteurSonsTel } from '../js/sons-rover.js';

// ---- Faux AudioContext : nœuds qui notent leurs sorties, pour vérifier le câblage ----

class FauxNoeud {
  constructor() {
    this.sorties = [];
    this.gain = { value: 1 };
    this.threshold = { value: 0 }; this.knee = { value: 0 }; this.ratio = { value: 1 };
    this.attack = { value: 0 }; this.release = { value: 0 };
  }
  connect(d) { this.sorties.push(d); return d; }
}

class FauxContexte {
  constructor(etat = 'running') { this.state = etat; this.destination = new FauxNoeud(); }
  createGain() { return new FauxNoeud(); }
  createDynamicsCompressor() { return new FauxNoeud(); }
  resume() { this.state = 'running'; return Promise.resolve(); }
  close() { this.state = 'closed'; }
}

/** Exécute `corps` avec un AudioContext factice, puis restaure l'original. */
async function avecFauxContexte(corps) {
  const avant = globalThis.AudioContext;
  globalThis.AudioContext = FauxContexte;
  try { return await corps(); } finally { globalThis.AudioContext = avant; }
}

// ---- Faux transport et faux émetteur pour le contrôleur ----

class FauxTransport extends EventTarget {
  constructor() { super(); this.envoyes = []; }
  demanderAudio() {}
  ecouter() {}
  envoyerVoix(p) { this.envoyes.push(p); return true; }
  relaisAudio() { return 0; }
  voieAudioOuverte() { return true; }
  lireCadenceVideo() { return 0; }
  commandesEngorgees() { return false; }
}

/** Émetteur factice : `compt` remplace les compteurs de la seconde. */
function fauxEmission(compt = {}) {
  return {
    octets: 0,
    statistiques: () => ({ codec: 2, trameMs: 60, paquets: 0, octets: 0 }),
    regler() {}, arreter() {},
    etatPiste: () => 'live',
    lireCompteurs: () => ({ capturees: 0, crete: -120, encodes: 0, envoyes: 0, bloques: 0, ...compt }),
  };
}

/** Contrôleur avec une horloge pilotée par `etat.t` (secondes) et le téléphone « prêt » (voie et poignée de main). */
function nouveauControleur(etat) {
  const transport = new FauxTransport();
  const c = new ControleurMicroPc({ transport, horlogeS: () => etat.t });
  clearInterval(c._minuterie);
  c.voieOuverte = true;
  c.distant = { ...c.distant, voie: true, hautParleur: true };
  return { c, transport };
}

const base = (extra = {}) => ({ parle: true, contexte: 'running', piste: 'live', capturees: 16000, encodes: 12, envoyes: 12, telRecus: 12, telZeros: 0, ...extra });

// ---- Volume de la voix : défaut, gain, séparation des sons ----

test('volume voix : défaut 1,0 ; gain de lecture ×1,5 borné à 0…1 de volume', () => {
  assert.equal(VOLUME_VOIX_DEFAUT, 1);
  assert.equal(GAIN_LECTURE_VOIX, 1.5);
  assert.equal(gainLectureVoix(1), 1.5);
  assert.equal(gainLectureVoix(0.5), 0.75);
  assert.equal(gainLectureVoix(3), 1.5, 'borné à 1');
  assert.equal(gainLectureVoix(-1), 0, 'borné à 0');
  assert.equal(gainLectureVoix('n’importe quoi'), 0);
});

test('séparation : le volume voix ne change pas le volume des sons, et inversement', async () => {
  await avecFauxContexte(() => {
    const s = new SortieAudio();
    s.assurer();
    s.reglerVolume(0.8); // sons
    const bus = s.busVoix();
    assert.equal(bus.gain.value, 1.5 * VOLUME_VOIX_DEFAUT, 'voix au défaut ×1,5');
    s.reglerVolumeVoix(0.5);
    assert.equal(bus.gain.value, 0.75, 'le curseur voix règle le bus voix');
    assert.equal(s.gain.gain.value, 0.8, 'le volume des sons ne bouge pas');
    s.reglerVolume(0.3);
    assert.equal(bus.gain.value, 0.75, 'le volume des sons ne touche pas à la voix');
  });
});

test('câblage : voix -> gain -> limiteur (seuil −1 dB) -> destination, sans passer par le volume des sons', async () => {
  await avecFauxContexte(() => {
    const s = new SortieAudio();
    s.assurer();
    const bus = s.busVoix();
    const limiteur = bus.sorties[0];
    assert.equal(bus.sorties.length, 1);
    assert.equal(limiteur.threshold.value, -1);
    assert.ok(limiteur.ratio.value >= 10, 'ratio élevé');
    assert.ok(limiteur.attack.value <= 0.01, 'attaque rapide');
    assert.equal(limiteur.sorties[0], s.ctx.destination, 'sortie commune');
    assert.equal(bus.sorties.includes(s.gain), false, 'la voix ne passe pas par le volume des sons');
    assert.equal(s.busVoix(), bus, 'un seul bus, créé une fois');
  });
});

test('sons : gain des sons -> compresseur -> volume des sons, le bus voix n’y est pas', async () => {
  await avecFauxContexte(async () => {
    const s = new SortieAudio();
    const ctx = s.assurer();
    const sons = new LecteurSonsTel({ sortie: s, fetchFn: async () => ({ ok: false }) });
    sons._chaine(ctx);
    assert.equal(sons.gainSons.sorties[0], sons.compresseur);
    assert.equal(sons.compresseur.sorties[0], s.gain);
    sons.reglerDemande(0.2);
    assert.equal(sons.gainSons.gain.value, 0.2);
    const bus = s.busVoix();
    assert.equal(bus.gain.value, 1.5 * VOLUME_VOIX_DEFAUT, 'le réglage des sons ne change pas la voix');
  });
});

test('reprendre : « running » seulement une fois l’AudioContext repris ; délai dépassé = état réel', async () => {
  await avecFauxContexte(async () => {
    const s = new SortieAudio();
    const ctx = s.assurer();
    ctx.state = 'suspended';
    assert.equal(await s.reprendre(), 'running');
    ctx.state = 'suspended';
    ctx.resume = () => new Promise(() => {}); // le navigateur ne répond pas
    assert.equal(await s.reprendre(20), 'suspended');
  });
});

test('volume voix : défaut 1 et réglage mémorisé (tolérant au stockage)', () => {
  assert.equal(etatBoutonParler({ liaison: true, micro: 'accorde', voieOuverte: true, telPret: true, audio: 'suspended' }).etat, 'pret');
  assert.match(etatBoutonParler({ liaison: true, micro: 'accorde', voieOuverte: true, telPret: true, audio: 'suspended' }).raison, /activer/);
  const m = new Map();
  const stock = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
  assert.equal(ecrireMicro(stock, 'abc'), true);
  assert.equal(lireMicro(stock), 'abc');
  assert.equal(lireMicro({ getItem() { throw new Error('bloqué'); } }), '');
});

test('micro choisi : identifiant exact dans les contraintes ; sans choix, contraintes inchangées', () => {
  assert.equal(contraintesMicro(true, 'abc').deviceId.exact, 'abc');
  assert.equal(contraintesMicro(false, 'abc').deviceId.exact, 'abc');
  assert.equal('deviceId' in contraintesMicro(true), false);
  assert.deepEqual(contraintesMicro(false), { echoCancellation: true, noiseSuppression: true, autoGainControl: true });
});

// ---- Diagnostic : le premier maillon en panne est désigné ----

test('diagnostic : au repos quand on ne parle pas', () => {
  assert.equal(diagnosticVoix({ parle: false, capturees: 0 }).maillon, 'repos');
});

test('diagnostic : audio du PC suspendu désigné en premier', () => {
  const d = diagnosticVoix(base({ contexte: 'suspended', capturees: 0 }));
  assert.equal(d.maillon, 'audio');
  assert.match(d.texte, /suspendu/);
});

test('diagnostic : piste du micro muette, désactivée ou arrêtée signalée', () => {
  assert.equal(diagnosticVoix(base({ piste: 'muette', capturees: 0 })).maillon, 'micro');
  assert.match(diagnosticVoix(base({ piste: 'desactivee' })).texte, /désactivée/);
  assert.match(diagnosticVoix(base({ piste: 'arretee' })).texte, /arrêtée/);
});

test('diagnostic : « capture 0 » quand le micro ne fournit aucun échantillon', () => {
  const d = diagnosticVoix(base({ capturees: 0, encodes: 0, envoyes: 0 }));
  assert.equal(d.maillon, 'capture');
  assert.match(d.texte, /^capture 0/);
});

test('diagnostic : « encodage 0 » quand l’audio arrive mais rien n’est encodé', () => {
  const d = diagnosticVoix(base({ capturees: 16000, encodes: 0, envoyes: 0 }));
  assert.equal(d.maillon, 'encodage');
  assert.match(d.texte, /^encodage 0/);
});

test('diagnostic : « envoi 0 » avec la cause quand les paquets ne sont pas émis (voie fermée, téléphone sans poignée de main)', () => {
  const bloque = diagnosticVoix(base({ encodes: 0, bloques: 40, raisonsEnvoi: ['voie audio fermée'] }));
  assert.equal(bloque.maillon, 'envoi');
  assert.match(bloque.texte, /voie audio fermée/);
  const refuse = diagnosticVoix(base({ envoyes: 0, raisonsEnvoi: ['téléphone sans poignée de main'] }));
  assert.equal(refuse.maillon, 'envoi');
  assert.match(refuse.texte, /^envoi 0/);
  assert.match(refuse.texte, /poignée de main/);
  assert.match(diagnosticVoix(base({ envoyes: 0 })).texte, /file d’envoi|file d'envoi/);
});

test('diagnostic : « téléphone ne reçoit pas » seulement après deux relevés consécutifs à 0', () => {
  const premier = diagnosticVoix(base({ telRecus: 0, telZeros: 1 }));
  assert.equal(premier.maillon, 'telephone?');
  assert.doesNotMatch(premier.texte, /ne reçoit pas/);
  const deux = diagnosticVoix(base({ telRecus: 0, telZeros: 2 }));
  assert.equal(deux.maillon, 'telephone');
  assert.match(deux.texte, /^téléphone ne reçoit pas/);
  assert.match(diagnosticVoix(base({ telRecus: 0, telZeros: 2, hautParleurCoupe: true })).texte, /haut-parleur du rover coupé/);
});

test('diagnostic : « tout circule » quand chaque maillon reçoit des paquets', () => {
  const d = diagnosticVoix(base());
  assert.equal(d.maillon, 'ok');
  assert.match(d.texte, /^tout circule/);
});

test('diagnostic : relevé du téléphone absent = n.d., jamais accusé', () => {
  const d = diagnosticVoix(base({ telRecus: null }));
  assert.equal(d.maillon, 'inconnu');
  assert.match(d.texte, /n\.d\./);
});

test('résumé : les lignes « voir » n’apparaissent que si elles sont fournies', () => {
  const sans = resumeQualite({ emis: { codec: 2, trameMs: 60, kbps: 10, relais: 0 } });
  assert.equal(sans.some((l) => /^Voir|^Diagnostic/.test(l)), false);
  const avec = resumeQualite({
    emis: { codec: 2, trameMs: 60, kbps: 10, relais: 0 },
    voir: { capturees: 16000, crete: -21.4, encodes: 17, envoyes: 17, telRecus: null, diagnostic: 'tout circule' },
  });
  assert.match(avec.find((l) => l.startsWith('Voir')), /capture 16000 éch\/s \(crête -21 dBFS\) · encodé 17\/s · envoyé 17\/s · téléphone reçoit n\.d\.\/s/);
  assert.equal(avec.at(-1), 'Diagnostic : tout circule');
});

// ---- Alerte de niveau branchée au contrôleur ----

test('alerte : crête sous −40 dBFS pendant 2 s sous pression, une seule fois par appui', () => {
  const etat = { t: 0 };
  const { c } = nouveauControleur(etat);
  const alertes = [];
  c.addEventListener('alerte', (ev) => alertes.push(ev.detail));
  c.prise.appuyer();
  c.emission = fauxEmission({ crete: -60 });
  for (etat.t = 0; etat.t <= 1; etat.t++) c._publierQualite();
  assert.equal(alertes.length, 0, 'pas encore 2 s');
  etat.t = 2; c._publierQualite();
  assert.equal(alertes.length, 1, 'déclenchée à 2 s');
  assert.equal(c.alerteMicro, 'micro muet ou mauvais périphérique');
  for (etat.t = 3; etat.t <= 6; etat.t++) c._publierQualite();
  assert.equal(alertes.length, 1, 'pas de nouveau déclenchement pendant le même appui');
});

test('alerte : niveau revenu au-dessus du seuil = réarmée ; relâcher efface le message', () => {
  const etat = { t: 0 };
  const { c } = nouveauControleur(etat);
  const alertes = [];
  c.addEventListener('alerte', (ev) => alertes.push(ev.detail));
  c.prise.appuyer();
  c.emission = fauxEmission({ crete: -60 });
  for (etat.t = 0; etat.t <= 2; etat.t++) c._publierQualite();
  assert.equal(alertes.length, 1);
  c.emission = fauxEmission({ crete: -20 }); // la voix revient : le compte repart de zéro
  etat.t = 3; c._publierQualite();
  c.emission = fauxEmission({ crete: -60 });
  for (etat.t = 4; etat.t <= 5; etat.t++) c._publierQualite();
  assert.equal(alertes.length, 1, 'pas encore 2 s depuis le retour de la voix');
  etat.t = 6; c._publierQualite();
  assert.equal(alertes.length, 2, 'réarmée après un niveau correct');
  c.relacher();
  assert.equal(c.alerteMicro, '', 'message effacé au relâchement');
});

test('alerte : AlerteNiveau seul, déclenchement unique puis réarmement au relâchement', () => {
  const a = new AlerteNiveau();
  assert.equal(a.pousser(-50, 0, true), false);
  assert.equal(a.pousser(-60, 1, true), false);
  assert.equal(a.pousser(-70, 2, true), true);
  assert.equal(a.pousser(-70, 3, true), false);
  assert.equal(a.pousser(-70, 4, false), false, 'relâché : réarmée');
  assert.equal(a.pousser(-70, 5, true), false);
  assert.equal(a.pousser(-70, 7, true), true);
});

// ---- Réception du téléphone : débit déduit du compteur cumulé, n.d. quand le relevé est vieux ----

test('réception du téléphone : paquets par seconde, modulo le compteur u16 ; n.d. quand il n’y a plus de relevé', () => {
  const etat = { t: 0 };
  const { c, transport } = nouveauControleur(etat);
  let qualite = [];
  c.addEventListener('qualite', (ev) => { qualite = ev.detail; });
  c.prise.appuyer();
  c.emission = fauxEmission({ crete: -20, capturees: 16000, encodes: 17, envoyes: 17 });
  const releve = (recus) => transport.dispatchEvent(new CustomEvent('voixstat', { detail: { recus, tamponMs: 80, pertes: 0, retards: 0, codec: 2 } }));
  releve(65530);
  etat.t = 1; releve(9); // compteur revenu à zéro après 65536 : (9 − 65530) modulo 65536 = 15
  c._publierQualite();
  assert.match(qualite.find((l) => l.startsWith('Voir')), /téléphone reçoit 15\/s/);
  assert.match(qualite.find((l) => l.startsWith("Diagnostic")), /^Diagnostic : tout circule/);
  etat.t = 2; releve(24); c._publierQualite(); // 15 paquets/s
  etat.t = 3; releve(24); c._publierQualite(); // 0 : premier relevé nul, encore « à confirmer »
  assert.doesNotMatch(qualite.find((l) => l.startsWith("Diagnostic")), /ne reçoit pas/);
  etat.t = 4; releve(24); c._publierQualite(); // deuxième relevé nul : le téléphone est accusé
  assert.match(qualite.find((l) => l.startsWith("Diagnostic")), /^Diagnostic : téléphone ne reçoit pas/);
  etat.t = 20; c._publierQualite(); // plus de relevé depuis 16 s
  assert.match(qualite.find((l) => l.startsWith('Voir')), /téléphone reçoit n\.d\.\/s/);
});
