// Prise de contact du relais par code court : nom du sujet, choix de l'offre, écoute en continu.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sujet, choisirOffre, ecouter, publier, etiquette, emballerReponse, reponseA, CODE_PAR_DEFAUT } from '../js/relais-signal.js';

test('sujet : le code 0001 par défaut, lettres et chiffres seulement', () => {
  assert.equal(CODE_PAR_DEFAUT, '0001');
  assert.equal(sujet('0001'), sujet(' 0001 '));
  assert.equal(sujet(''), sujet('0001'));
  assert.notEqual(sujet('0001'), sujet('0002'));
  assert.match(sujet('Ab-12 !'), /^roveros-relais-[0-9a-f]{6}-ab12$/);
});

test('choisirOffre : la plus récente et assez fraîche, jamais deux fois la même, jamais une réponse', () => {
  const m = (message, time, ageS) => ({ id: String(time), message, time, ageS });
  const liste = [m('RV1.o.vieille', 100, 300), m('RV1.o.a', 200, 80), m('RV1.r.reponse', 250, 10), m('RV1.o.b', 300, 20)];
  assert.equal(choisirOffre(liste).message, 'RV1.o.b');
  assert.equal(choisirOffre(liste, { deja: new Set(['RV1.o.b']) }).message, 'RV1.o.a');
  assert.equal(choisirOffre(liste, { deja: new Set(['RV1.o.b', 'RV1.o.a']) }), null, 'la vieille est trop ancienne');
  assert.equal(choisirOffre([]), null);
});

function fluxNdjson(lignes) {
  const enc = new TextEncoder();
  return new ReadableStream({ start(c) { for (const l of lignes) c.enqueue(enc.encode(`${JSON.stringify(l)}\n`)); c.close(); } });
}

test('écoute : l\'âge vient de l\'horloge du relais, les lignes coupées en deux sont recollées, reprise depuis le dernier message', async () => {
  const appels = [];
  const recus = [];
  let n = 0;
  const fetchFn = async (url) => {
    appels.push(url);
    n++;
    if (n === 1) {
      const enc = new TextEncoder();
      const l1 = `${JSON.stringify({ id: 'x', time: 1000, event: 'open' })}\n`;
      const l2 = `${JSON.stringify({ id: 'a', time: 940, event: 'message', message: 'RV1.o.zzz' })}\n`;
      return { ok: true, body: new ReadableStream({ start(c) { c.enqueue(enc.encode(l1 + l2.slice(0, 20))); c.enqueue(enc.encode(l2.slice(20))); c.close(); } }) };
    }
    return { ok: true, body: new ReadableStream({ start() { /* reste ouvert */ } }) };
  };
  const arret = ecouter('0001', { depuis: '2m', surMessage: (m) => recus.push(m) }, fetchFn);
  for (let i = 0; i < 100 && appels.length < 2; i++) await new Promise((r) => setTimeout(r, 50)); // le flux 1 se termine, l'écoute se rouvre
  arret();
  assert.deepEqual(recus.map((m) => [m.id, m.message, m.ageS]), [['a', 'RV1.o.zzz', 60]]);
  assert.match(appels[0], /since=2m/);
  assert.match(appels[1], /since=a/, 'la reprise ne rejoue pas les anciens messages');
});

test('publier : envoie le texte et rend l\'identifiant ; une réponse refusée est une erreur lisible', async () => {
  let vu;
  const ok = await publier('0001', 'RV1.o.abc', async (url, opts) => { vu = { url, opts }; return { ok: true, json: async () => ({ id: 'id42' }) }; });
  assert.equal(ok, 'id42');
  assert.equal(vu.opts.method, 'POST');
  assert.equal(vu.opts.body, 'RV1.o.abc');
  assert.match(vu.url, /^https:\/\/ntfy\.sh\/roveros-relais-/);
  await assert.rejects(publier('0001', 'x', async () => ({ ok: false, status: 429 })), /429/);
});

void fluxNdjson;

test('étiquette : la réponse n\'est reconnue que par l\'offre à laquelle elle répond', () => {
  const offreA = 'RV1.o.AAAAAAAAAAAAAAAAAAAA';
  const offreB = 'RV1.o.BBBBBBBBBBBBBBBBBBBB';
  const rep = emballerReponse(offreA, 'RV1.r.xyz');
  assert.notEqual(etiquette(offreA), etiquette(offreB));
  assert.equal(etiquette(offreA), etiquette(offreA));
  assert.notEqual(etiquette('RV1.o.mêmeDébut-1'), etiquette('RV1.o.mêmeDébut-2'), 'deux offres au même début ont des étiquettes différentes');
  assert.equal(reponseA(offreA, rep), 'RV1.r.xyz');
  assert.equal(reponseA(offreB, rep), null, 'une autre offre ne prend pas la réponse');
  assert.equal(reponseA(offreA, 'RV1.r.xyz'), null, 'une réponse sans étiquette est refusée');
  assert.equal(reponseA(offreA, `@${etiquette(offreA)} texte quelconque`), null);
});
