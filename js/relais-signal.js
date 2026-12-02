// relais-signal.js — la prise de contact du relais par un CODE COURT (0001 par défaut) : le téléphone et le PC se retrouvent
// tout seuls, sans copier de longs textes. Un relais public gratuit (ntfy.sh) ne fait que passer les deux messages
// d'appairage WebRTC (l'offre du téléphone, la réponse du PC) ; ensuite la liaison est directe entre les deux appareils.
// Ce qu'il voit : le code, et la description de connexion WebRTC (adresses réseau, souvent masquées par mDNS).
// Ce n'est PAS un secret fort : n'importe qui qui connaîtrait le code et le sujet pourrait proposer une connexion ; le
// téléphone n'accepte qu'UNE réponse, et le rover reste soumis aux règles de relais-regles.js.

export const CODE_PAR_DEFAUT = '0001';
const BASE = 'https://ntfy.sh/';
const PREFIXE_SUJET = 'roveros-relais-9c41e7-';

/** Nom du sujet public pour un code (lettres et chiffres seulement). */
export function sujet(code) {
  const propre = String(code ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24) || CODE_PAR_DEFAUT;
  return PREFIXE_SUJET + propre;
}

/** Publie un texte sur le sujet du code. Renvoie l'identifiant du message. */
export async function publier(code, texte, fetchFn = fetch) {
  const rep = await fetchFn(BASE + sujet(code), { method: 'POST', body: texte });
  if (!rep.ok) throw new Error(`Le relais de rendez-vous a refusé le message (${rep.status})`);
  try { return (await rep.json()).id ?? null; } catch { return null; }
}

/**
 * Écoute un sujet en continu (une seule requête longue) : appelle `surMessage({ id, time, message, ageS })` pour chaque
 * message, y compris ceux des dernières `depuis` (« 2m » ou l'identifiant d'un message : seulement ce qui suit).
 * `ageS` = âge du message selon l'horloge du relais (insensible à l'heure des appareils). Reprend seul après une coupure.
 * Renvoie une fonction qui arrête l'écoute.
 */
export function ecouter(code, { depuis = '2m', surMessage, surErreur = () => {} }, fetchFn = fetch) {
  const arret = new AbortController();
  let derniereId = null;
  (async () => {
    let essais = 0;
    while (!arret.signal.aborted) {
      try {
        const since = derniereId ?? depuis;
        const rep = await fetchFn(`${BASE}${sujet(code)}/json?since=${encodeURIComponent(since)}`, { signal: arret.signal });
        if (!rep.ok || !rep.body) throw new Error(`relais de rendez-vous : ${rep.status}`);
        essais = 0;
        const lecteur = rep.body.getReader();
        const decodeur = new TextDecoder();
        let reste = '';
        let maintenantRelais = null;
        for (;;) {
          const { done, value } = await lecteur.read();
          if (done) break;
          reste += decodeur.decode(value, { stream: true });
          let i;
          while ((i = reste.indexOf('\n')) >= 0) {
            const ligne = reste.slice(0, i).trim();
            reste = reste.slice(i + 1);
            if (!ligne) continue;
            let m;
            try { m = JSON.parse(ligne); } catch { continue; }
            if (m.event === 'open') { maintenantRelais = m.time; continue; }
            if (m.event !== 'message' || typeof m.message !== 'string') continue;
            derniereId = m.id;
            surMessage({ id: m.id, time: m.time, message: m.message, ageS: maintenantRelais != null ? Math.max(0, maintenantRelais - m.time) : 0 });
          }
        }
      } catch (e) {
        if (arret.signal.aborted) return;
        surErreur(e);
        essais++;
        await new Promise((r) => setTimeout(r, Math.min(1000 * essais, 5000)));
      }
    }
  })();
  return () => arret.abort();
}

/** Parmi des messages reçus, la dernière OFFRE assez récente et pas encore traitée (ou null). */
export function choisirOffre(messages, { ageMaxS = 110, deja = new Set() } = {}) {
  let choix = null;
  for (const m of messages) {
    if (!m.message.startsWith('RV1.o.') || m.ageS > ageMaxS || deja.has(m.message)) continue;
    if (!choix || m.time >= choix.time) choix = m;
  }
  return choix;
}

/**
 * Étiquette d'une offre (son empreinte). La réponse du PC la porte en préfixe (« @étiquette RV1.r.… ») :
 * le téléphone n'accepte QUE la réponse faite à SON offre. Sans cela, une autre page qui écoute le même code (un essai
 * oublié, un second PC) répondait à l'offre et prenait la liaison.
 */
export function etiquette(offre) {
  // empreinte FNV-1a de TOUTE l'offre (le début d'une offre est le même pour toutes : « v=0 o=- … »)
  let h = 0x811c9dc5;
  for (const c of String(offre)) { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

export function emballerReponse(offre, reponse) {
  return `@${etiquette(offre)} ${reponse}`;
}

/** La réponse faite à `offre` (ou null si le message n'en est pas une, ou répond à une autre offre). */
export function reponseA(offre, message) {
  const prefixe = `@${etiquette(offre)} `;
  if (!message.startsWith(prefixe)) return null;
  const reponse = message.slice(prefixe.length);
  return reponse.startsWith('RV1.r.') ? reponse : null;
}
