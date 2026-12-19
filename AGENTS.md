# France in a Cube

Une maquette 3D de la France dans un cube, construite avec des données ouvertes de data.gouv.fr. **La finalité est un jeu mobile** : chaque choix se juge d'abord sur un téléphone.

## Règles du projet

- **Données** : uniquement data.gouv.fr. Chaque jeu est déclaré dans `datasets.json` (page, URL, licence), stocké brut dans `data/raw/`, puis transformé par `scripts/build-data.mjs`. Rien de dessiné à la main ne remplace une donnée.
- **Données lourdes** : quand le seul jeu disponible est gros mais statique (profondeurs marines du Shom, ~590 Mo), on le télécharge hors du projet, on l'aplatit à l'échelle de la scène, et on ne garde que le fichier produit (`scripts/build-depth.mjs` → `public/data/depth.bin`, 192², 36 Ko ; avec `--hi` → `depth-hi.bin`, 512², 256 Ko, servi seulement en hi poly). De même pour le relief détaillé de la BD ALTI de l'IGN, 184 Mo (`scripts/build-relief.mjs` → `public/data/height-hi.bin`, 1024², 1 Mo, servi seulement en vue Dedans ; et `public/data/relief/`, 117 dalles de 256² à ~320 m, 64 Ko chacune, dont on ne charge que les quelques-unes autour de l'élément sélectionné). Et pour les fleuves et lacs de la BD Carthage du Sandre, 64 Mo de shapefiles (`scripts/build-water.mjs` → `public/data/water.bin`, 278 Ko de tracés simplifiés).
- **Choix des jeux** : tirage au sort légèrement pondéré (`scripts/draw.mjs`), pas par importance du thème. On garde les jeux petits et parlants.
- **Fond de carte** : le relief réel, volontairement amplifié pour être lisible et ludique. L'amplification diminue quand on s'approche : pleine en vue Cube, environ 0,8 en Carte, 0,2 en Dedans ; en Près, presque aucune : la terre (France et voisins) descend en douceur à son altitude réelle à l'échelle du plan, ×5 pour rester lisible (`TRUE_EXAG`), juste au-dessus de l'eau (`trueK` dans `src/shared.js`), et la sélection en tient compte. Les départements sont une texture d'identifiants, pas des maillages. En vue Dedans, une pièce de terrain fin (environ 680 km de côté) se pose autour du point visé : la forme d'ensemble reste celle du maillage de base, et le détail mesuré (vallées, crêtes) s'y ajoute, moins amplifié pour ne pas faire d'aiguilles. Il monte en douceur à l'arrivée, son bord rejoint le maillage de base sans couture, et la pièce se recentre quand on déplace la carte. Quand un élément est sélectionné, une seconde pièce encore plus fine (environ 205 km de côté, ~0,7 km entre deux sommets) se pose autour de lui une fois la caméra arrivée : elle ajoute au terrain fin le détail des dalles, monte en douceur, rejoint la pièce fine sans couture, et redescend avant de remonter autour d'un autre élément.
- **Outre-mer** : les cinq îles sont posées au large, dans le golfe de Gascogne, loin des côtes et de l'Espagne (`OFFSHORE` dans `scripts/build-data.mjs`). Leurs ports et leurs navires suivent. Autour d'elles, la profondeur remonte vers le rivage pour dessiner un halo clair (`shoreHalo` dans `src/main.js`), puisque le fond mesuré à cet endroit est celui du golfe.
- **Fleuves et lacs** : les cours d'eau de plus de 25 km (classes 1 à 3 de la BD Carthage) et les lacs d'au moins 0,6 km², métropole et Corse. Aucun maillage : les tracés sont dessinés une fois, au premier allumage, dans une texture de 2048² d'un octet par point (`src/layers/water.js`), que le terrain lit pour se colorer en eau. L'eau suit donc le relief à tous les niveaux de détail. Les traits sont volontairement élargis, comme le relief est amplifié ; vus de loin, les plus fins s'effacent d'eux-mêmes et seuls les fleuves restent. Rien sur les îles d'outre-mer ni sur leurs cartes locales.
- **Mer** : couleur selon la profondeur mesurée, une seule houle très légère. Pas de motif qui se déplace sur l'eau.
- **Coffrage** : des planches épaisses entourent le bloc, leur chant dépasse juste de l'eau (`src/cube.js`).
- **Éclairage** : celui d'une sculpture au musée. Dans la simulation, le cube fait 2 m de côté (1 unité = 2 m) : une grande table de consultation au milieu d'une salle au sol de pierre. Une verrière zénithale froide et douce, seule à porter des ombres, et trois projecteurs chauds sur rail à 4,80 m (principal, débouchage, contre-jour). Chaque lumière est légèrement volumétrique : un cône additif à peine visible, sans raymarching (`src/lights.js`).
- **Pays voisins** : leur relief en fil de fer autour de la France, qui s'efface sur environ 500 km puis disparaît (`npm run neighbors` → `public/data/neighbors.bin`). Altitudes estimées d'après la teinte d'un fond de relief, calées sur la France. Aux frontières terrestres, le terrain de la France s'arrête net, sans falaise. Rien autour des îles d'outre-mer, qui ne sont pas à leur vraie place.
- **Rendu** : WebGPU uniquement (three.js, TSL), sans repli WebGL. Une seule caméra, toujours tournée vers le cube.
- **Langue** : on travaille en français. Pas d'historique dans les documents pendant le prototypage : on décrit l'état voulu.

## Contraintes mobile

- **Géométrie** : un maillage par couche, peu de faces. Terrain 192×192 sommets, plus en vue Dedans une pièce fine de 301² sommets (401² en hi poly) et, autour de l'élément sélectionné, une pièce de 301² sommets (391² en hi poly), coques de navire de 7 faces, tout le reste instancié.
- **Niveau de détail** : un interrupteur général, low poly par défaut (c'est la version mobile), hi poly à la demande. La vue Cube est toujours en low poly, et l'interrupteur n'y est pas proposé. Une couche qui a une version détaillée la branche dans `apply()` de `src/main.js` ; aujourd'hui les navires (coque de 7 faces, ou carène lissée avec pont, timonerie et mât) et les fonds marins, de la France comme des cartes locales (grille de 512² chargée à la première demande, relief du fond ombré sous l'eau), et les deux pièces de terrain fin de la vue Dedans. `?hipoly` y arrive directement.
- **Shaders** : légers, sans raymarching ni passe lourde. Les nuages l'illustrent : des flocons flous tournés vers la caméra, tirés d'une image de 128×128 calculée au démarrage, dont la superposition fait le volume. Un seul bitmap 8×8 généré en code habille la scène.
- **Textures et fichiers** : petits et binaires (`depid.bin` 256 Ko, `height.bin` 36 Ko, `france.json` ~30 Ko). Pas d'image lourde.
- **Sélection** : par calcul dans le champ de hauteur (`france.pick`), jamais par lancer de rayon sur tous les triangles.
- **Entrées** : tout doit marcher au doigt. Toucher = sélectionner, glisser = tourner, pincer = changer de vue, glisser à deux doigts = déplacer la carte (à la souris : clic droit ou Maj + glisser ; au clavier : les flèches). Le déplacement vaut en vue Carte et Dedans, le point visé ne quitte pas le plateau, et la vue Cube recentre. Le survol n'existe qu'à la souris.
- **Cartes locales** : toucher une île d'outre-mer remplace la carte de France par la carte de sa zone (`scripts/build-local.mjs` → `public/data/local-*.bin` ; avec `--hi`, leurs fonds détaillés `local-*-hi.bin`), l'île restant au même endroit de l'écran. Un cran en arrière ramène à la France.
- **Navigation** : des vues fixes par crans (Cube, Carte, Dedans), pas de zoom libre. « Dedans » montre une région et ses voisins. Toucher un élément mène directement au zoom maximal, « Près » : l'élément au centre, la caméra à la distance où il remplit l'écran (bouton caché sans élément sélectionné). Un cran en arrière revient à Dedans sans relâcher l'élément, un autre le relâche. Retoucher l'élément sélectionné le relâche et ramène à la vue d'où on l'avait touché.
- **Ambiance** : la scène est animée mais toujours « zen ». Mouvements lents et discrets, effets légers (instances + shader, pas de particules par milliers), événements vifs rares : un éclair toutes les 12 à 25 secondes au plus, jamais de clignotement continu.
- **Calques qui s'éteignent** : rien ne disparaît d'un coup. Les navires s'effacent en un dixième de seconde dans un petit nuage translucide qui gonfle vite autour d'eux, puis s'étale et se dissipe doucement en près d'une seconde, sans flash (`src/poof.js` : un seul maillage instancié de flocons, les motifs des nuages). Les nuages partent chacun à leur moment et à leur manière, en moins d'une seconde, d'un mouvement amorti : vif au départ, très doux à la fin : dissous par les bords, emportés par le vent, montant en s'étalant, ou effondrés flocon par flocon, et leur ombre part avec eux (`exitOf` dans `src/layers/sky.js`). Le vent, la pluie, le brouillard, les éclairs, la couleur des départements, le réseau des plans de mobilité et les fleuves et lacs s'effacent en fondu (`fade()` dans `src/main.js`). Rallumer un calque le fait revenir de la même façon.
- **Ciel** : habillage de jeu vidéo tiré des relevés SYNOP (`npm run sky`, à la main → `public/data/sky.json`) : nuages en flocons placés à la hauteur de base mesurée (bas = nappe, haut = voile), chevrons de vent, pluie, nappes de brouillard, éclairs. Le fichier garde les 24 derniers relevés (trois jours) ; deux boutons remontent le temps. Les précipitations suivent le type donné par le relevé (bruine, pluie, averse, neige) et les millimètres par heure. `?meteo=demo` ajoute tous les types et un orage pour voir les effets. Le ciel colle au relevé : pas de pluie, d'orage ni d'éclair sans station qui le mesure ; le témoin de l'interface dit s'il y a des orages.
- **Vue de dessus** : un interrupteur fait monter la même caméra à la verticale, nord en haut, avec 3° d'ouverture vue de très loin : pas de perspective sensible, sans seconde caméra. Les crans de vue restent les mêmes. `?dessus` y arrive directement.
- **Interface** : rudimentaire. Interrupteurs et boutons, aucune case à cocher ni liste déroulante. Un calque éteint ne montre que son interrupteur : années, légende et relevé n'apparaissent qu'une fois allumé.

## Commandes

```
npm run fetch        # télécharge les jeux de datasets.json dans data/raw/
npm run build:data   # data/raw/ → public/data/
npm run dev          # serveur local
npm run build        # build de production
npm run sky          # dernier relevé météo → public/data/sky.json (à relancer à la main)
npm run neighbors    # relief des pays voisins → public/data/neighbors.bin (à la main)
npm run water -- <cours d'eau.zip> <plans d'eau.zip>   # fleuves et lacs → public/data/water.bin (à la main)
npm run relief -- <archive BD ALTI>   # relief détaillé de la vue Dedans → public/data/height-hi.bin et relief/ (à la main)
npm run draw         # tirage au sort de nouveaux jeux
```

`?fixe` dans l'URL coupe les animations (captures) ; `?fixe&dep=2B` arrive centré sur un département. `?releve=2026-12-13T06` choisit un relevé météo. `?vue=cube` (ou `carte`, `dedans`) choisit la vue d'arrivée .

## Ajouter une couche

1. Une entrée dans `datasets.json`.
2. Une étape dans `scripts/build-data.mjs`, qui écrit dans `france.json` ou dans un fichier binaire.
3. Un module dans `src/layers/`, branché dans `src/main.js` et déclaré dans `src/ui.js`.
