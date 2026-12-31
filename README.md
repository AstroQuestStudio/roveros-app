<img src="docs/img/banniere.png" alt="L’application RoverOS sur ordinateur et sur téléphone, en mode Démo" width="100%">

# RoverOS, la télécommande web

Pilotez un rover à roues Mecanum depuis un téléphone ou un ordinateur : manettes tactiles, carte dessinée en direct par le sonar, modes autonomes et mission de compétition suivie étape par étape.

### [▶ Essayer la démo, sans rover](https://astroqueststudio.github.io/roveros-app/?demo)

Un rover simulé tourne dans la page. Rien à installer, rien à brancher.

> Toutes les images de cette page viennent du mode Démo (version 57), donc d’un rover simulé.

## Il explore seul et dessine sa carte

![Le rover simulé explore une pièce et trace les murs sur la carte](docs/img/exploration.gif)

Le sonar balaie, les murs apparaissent, le rover choisit où aller ensuite. Lecture accélérée 5 fois.

## Deux pouces suffisent

<table>
<tr>
<td width="42%"><img src="docs/img/pilotage.gif" alt="Pilotage au pouce sur téléphone : les deux manettes, la carte et la trajectoire"></td>
<td>

**À gauche on se déplace, à droite on tourne.** Les deux se combinent : les roues Mecanum permettent d’avancer en tournant et de glisser de côté.

- **Arrêt d’urgence** toujours visible, un seul toucher.
- **Toucher la carte** envoie le rover à cet endroit.
- **Incliner** le téléphone pilote aussi.
- **Sur PC** : clavier, manette Xbox ou PlayStation.

</td>
</tr>
</table>

## La compétition, étape par étape

<table>
<tr>
<td width="50%"><img src="docs/img/competition.gif" alt="Suivi en direct de la mission de compétition, du départ à l’arrêt final"></td>
<td width="50%"><img src="docs/img/score.png" alt="Feuille de score préremplie avec les mesures du rover"></td>
</tr>
<tr>
<td><b>Suivi en direct.</b> 3 m tout droit, 10 s de pause, quart de tour, arrêt à 30 cm du premier obstacle, demi-tour, arrêt à 10 cm du second.</td>
<td><b>Feuille de score.</b> Les mesures du rover sont proposées ; le total suit le barème de l’épreuve et reste une estimation.</td>
</tr>
</table>

Pour la rejouer : ouvrez la démo, touchez 🏁, puis « Départ ».

## Tout le reste, sous la main

<table>
<tr>
<td width="33%"><img src="docs/img/tel-modes.png" alt="Écran Modes : aller ici, course, explorer, patrouille, chien, calibrer"></td>
<td width="33%"><img src="docs/img/tel-bord.png" alt="Tableau de bord : tension, vitesse, sonar, cap, position"></td>
<td>

**Modes autonomes** : explorer, patrouiller, suivre une cible, revenir à la base.

**Tableau de bord** : batterie, vitesse, sonar, position.

**Pilotage à distance** : un téléphone posé sur le rover relaie les commandes, la vidéo et la voix vers un PC, par Internet.

**Hors ligne** : une fois installée, l’application marche sans connexion.

</td>
</tr>
</table>

## Se connecter

| Navigateur | Vrai rover (Bluetooth) | Démo et simulateur |
|---|:---:|:---:|
| Chrome sur Android | ✅ | ✅ |
| Chrome ou Edge sur ordinateur | ✅ | ✅ |
| iPhone, Firefox | ❌ | ✅ |

## Sous le capot

Un site **statique** en JavaScript, sans compilation ni dépendance chargée au démarrage. Le rover simulé parle le même protocole que le vrai.

```sh
python -m http.server 8000      # puis http://localhost:8000/?demo
```

```sh
node --test                     # les tests (Node 22)
```

**[Lire le guide complet](docs/GUIDE.md)** : connexion, raccourcis, poste de contrôle PC, vidéo, voix, organisation du code.

## Ce qui reste à prouver

La mission de compétition n’a encore jamais roulé sur le vrai rover. La voix et le suivi par caméra restent à valider sur de vrais téléphones.

## Crédits

Police [Geist](https://github.com/vercel/geist-font), licence SIL OFL 1.1. Direction visuelle inspirée d’[unslop](https://github.com/heydamir/unslop) (Damir Sokolovsky, CC BY 4.0).
