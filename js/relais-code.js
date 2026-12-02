// relais-code.js — le « code » d'appairage du relais : une description de connexion WebRTC (offre ou réponse),
// compressée puis écrite en caractères sûrs (base64url), pour la copier d'un appareil à l'autre. Aucun serveur.
//
//   RV1.<type>.<données>     type : « o » (offre, du téléphone) ou « r » (réponse, du poste de contrôle)

const PREFIXE = 'RV1';

function versBase64Url(octets) {
  let s = '';
  for (const o of octets) s += String.fromCharCode(o);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function depuisBase64Url(texte) {
  const b = texte.replaceAll('-', '+').replaceAll('_', '/');
  const s = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function passer(octets, flux) {
  const sortie = new Blob([octets]).stream().pipeThrough(flux);
  return new Uint8Array(await new Response(sortie).arrayBuffer());
}

/** { type: 'offer' | 'answer', sdp } -> « RV1.o.… ». */
export async function encoderCode(description) {
  const type = description.type === 'offer' ? 'o' : description.type === 'answer' ? 'r' : null;
  if (!type || typeof description.sdp !== 'string') throw new Error('description invalide');
  const compresse = await passer(new TextEncoder().encode(description.sdp), new CompressionStream('deflate-raw'));
  return `${PREFIXE}.${type}.${versBase64Url(compresse)}`;
}

/** « RV1.o.… » -> { type, sdp }. Lève une erreur lisible si le texte n'est pas un code (espaces et retours ignorés). */
export async function decoderCode(texte) {
  const propre = String(texte ?? '').replace(/\s+/g, '');
  const m = /^RV1\.([or])\.([A-Za-z0-9_-]+)$/.exec(propre);
  if (!m) throw new Error("Ce texte n'est pas un code de relais (il commence par RV1.)");
  let sdp;
  try {
    sdp = new TextDecoder().decode(await passer(depuisBase64Url(m[2]), new DecompressionStream('deflate-raw')));
  } catch {
    throw new Error('Code abîmé : copiez-le en entier, sans rien enlever');
  }
  if (!sdp.startsWith('v=0')) throw new Error('Code abîmé : copiez-le en entier, sans rien enlever');
  return { type: m[1] === 'o' ? 'offer' : 'answer', sdp };
}
