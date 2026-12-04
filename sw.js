// sw.js — service worker : garde tous les fichiers de l'application en cache pour qu'elle
// fonctionne hors ligne une fois ouverte. Stratégie : réseau d'abord (la dernière version, toujours), cache en secours.
// Quand vous modifiez un fichier, changez VERSION ci-dessous (et js/version.js : un test vérifie qu'ils concordent).

const VERSION = 'roveros-v47';
const FICHIERS = [
  './', 'index.html', 'manifest.webmanifest', 'css/style.css',
  'js/app.js', 'js/bord.js', 'js/carte.js', 'js/faux-rover.js', 'js/figures.js', 'js/figures-panneau.js', 'js/firmware.js', 'js/icones.js', 'js/inclinaison.js',
  'js/journal.js', 'js/maj.js', 'js/manettes.js', 'js/protocole.js', 'js/qr.js', 'js/reglages.js', 'js/transport.js',
  'js/diagnostic.js', 'js/trace.js', 'js/latence.js', 'js/lissage.js', 'js/contours.js', 'js/patrouille.js', 'js/materiel.js', 'js/carte-globale.js', 'js/repere.js', 'js/gabarit.js', 'js/vitesse.js', 'js/transport-ble.js', 'js/transport-demo.js', 'js/transport-ws.js', 'js/transport-relais.js', 'js/relais.js', 'js/relais-rtc.js', 'js/relais-code.js', 'js/relais-regles.js', 'js/version.js', 'js/manette-jeu.js', 'js/relais-video.js', 'js/hud-video.js', 'js/suivi-camera.js', 'js/relais-mqtt.js', 'js/mqtt-mini.js', 'js/relais-liaison.js', 'js/relais-signal.js', 'js/utile.js', 'js/course.js', 'js/course-ui.js', 'js/demo.js', 'js/demo-jpo.js', 'js/demo-jpo-ui.js', 'js/micro-pc.js', 'js/sons-rover.js',
  'sons/index.json', 'sons/bip-r2.wav', 'sons/klaxon.wav', 'sons/robot-ok.wav',
  'sons/robot-surpris.wav', 'sons/robot-triste.wav', 'sons/sirene.wav', 'sons/voix-attention-yves.mp3',
  'sons/voix-attention-yvette.mp3', 'sons/voix-bonjour-yves.mp3', 'sons/voix-bonjour-yvette.mp3', 'sons/voix-jpo-yves.mp3',
  'sons/voix-jpo-yvette.mp3', 'sons/voix-merci-yves.mp3', 'sons/voix-merci-yvette.mp3', 'sons/voix-pieds-yves.mp3',
  'sons/voix-pieds-yvette.mp3', 'sons/voix-suivre-yves.mp3', 'sons/voix-suivre-yvette.mp3',
  'css/polices/geist-latin-wght-normal.woff2', 'css/polices/geist-mono-latin-wght-normal.woff2',
  'icones/icone.svg', 'icones/icone-192.png', 'icones/icone-512.png', 'icones/icone-masquable-512.png',
];

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(VERSION).then((c) => c.addAll(FICHIERS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches.keys()
      .then((cles) => Promise.all(cles.filter((c) => c !== VERSION).map((c) => caches.delete(c))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // Réseau d'abord (toujours la dernière version quand on est en ligne), cache en secours (hors ligne ou réseau lent :
  // au bout de 4 s on sert la copie gardée). `no-cache` : le navigateur revalide au lieu de resservir une vieille copie.
  ev.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const memo = await cache.match(req, { ignoreSearch: true });
      const reseau = fetch(req, { cache: 'no-cache' }).then((rep) => {
        if (rep.ok) cache.put(req, rep.clone());
        return rep;
      });
      if (!memo) return reseau;
      const delai = new Promise((resolve) => setTimeout(() => resolve(memo), 4000));
      return Promise.race([reseau.catch(() => memo), delai]);
    }),
  );
});
