import * as THREE from 'three/webgpu'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { SHORE_REACH, buildCube, seaDetail } from './cube.js'
import { buildTerrain } from './france.js'
import { buildNeighbors, neighborAlt } from './neighbors.js'
import { buildLights, buildPipeline } from './lights.js'
import { carValues, carsOn } from './layers/cars.js'
import { planValues, plansOn } from './layers/plans.js'
import { buildShips } from './layers/ships.js'
import { buildPoofs } from './poof.js'
import { aimWater, drawWater, waterOn } from './layers/water.js'
import { buildSky, demoSky, skyFade, skyFrame, skyGone, skyShow } from './layers/sky.js'
import { buildUi, fatal } from './ui.js'
import { MAP_Y, SEA_LEVEL, reliefU, trueK } from './shared.js'

async function start() {
  // WebGPU uniquement : aucun repli WebGL.
  const adapter = navigator.gpu && (await navigator.gpu.requestAdapter())
  if (!adapter) return fatal('WebGPU requis : ce navigateur ne le propose pas.')

  const base = `${import.meta.env.BASE_URL}data/`
  const data = await (await fetch(`${base}france.json`)).json()
  const bin = async (file) => new Uint8Array(await (await fetch(base + file)).arrayBuffer())
  const [ids, height, depth] = await Promise.all([bin(data.grids.ids.file), bin(data.grids.height.file), data.grids.depth ? bin(data.grids.depth.file) : null])

  // ciel observé : fichier facultatif, produit à la main par `npm run sky`
  const skyData = await fetch(`${base}sky.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
  if (skyData) data.sky = skyData
  const skyDemo = new URLSearchParams(location.search).get('meteo') === 'demo'

  const renderer = new THREE.WebGPURenderer({ antialias: false }) // l'anticrénelage se fait dans la passe de rendu (lights.js), pas sur l'écran
  await renderer.init()
  if (!renderer.backend.isWebGPUBackend) return fatal('WebGPU requis : le moteur n’a pas pu démarrer en WebGPU.')
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  renderer.setSize(innerWidth, innerHeight)
  renderer.shadowMap.enabled = true
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  document.body.prepend(renderer.domElement)

  const still = new URLSearchParams(location.search).has('fixe') // ?fixe : pas d'animation d'entrée ni de rotation (captures)
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0x06080d)
  const camera = new THREE.PerspectiveCamera(34 /* = FOV */, innerWidth / innerHeight, 0.02, 30)
  camera.position.set(0.45, 1.25, 1.45) // vue depuis le sud : le nord est au fond

  // Une seule caméra, verrouillée sur le cube.
  const controls = new OrbitControls(camera, renderer.domElement)
    controls.enablePan = false
  controls.enableDamping = true
  controls.enableZoom = false // le zoom libre est remplacé par trois vues fixes
  controls.minPolarAngle = 0.25

  // Trois vues, trois niveaux : la molette passe de l'une à l'autre, un cran par geste.
  const VIEWS = [
    { name: 'Cube', dist: 3.95, target: [0, 0.06, 0], maxPolar: 1.5 }, // le cube entier et son faisceau
    { name: 'Carte', dist: 1.9, target: [0, MAP_Y + 0.08, 0], maxPolar: 1.3 }, // la France plein cadre, depuis le bord du cube
    // zoom maximal : un élément et ses voisins. On y arrive en touchant un élément (qui se place au centre) ou par un cran de plus.
    { name: 'Dedans', dist: 0.66, target: [0, MAP_Y + 0.07, 0.05], maxPolar: 1.15 },
  ]
  // Le zoom maximal, seulement avec un élément sélectionné : on y arrive en le touchant, et l'élément remplit l'écran.
  const NEAR = { name: 'Près', fill: 1.05, min: 0.05, port: 0.03 } // marge autour de l'élément ; distance minimale ; rayon pris pour un port
  // on arrive sur la vue Carte, celle qui sert le plus ; `?vue=cube` choisit une autre vue (captures)
  const START = ((i) => (i < 0 ? 1 : i))(VIEWS.findIndex((v) => v.name.toLowerCase() === (new URLSearchParams(location.search).get('vue') || 'carte').toLowerCase()))
  const view = { index: START, dist: VIEWS[START].dist, maxPolar: VIEWS[START].maxPolar, target: new THREE.Vector3(...VIEWS[START].target), goal: new THREE.Vector3() }
  let wheelLast = -1e9
  const WHEEL_GAP = 120 // ms de silence qui séparent deux gestes
  const FOV = 34, TOP_FOV = 3
  // amplification du relief selon la distance de la caméra : 1 = celle du maillage, prévue pour la vue Cube
  const RELIEF = [[0.66, 0.2], [1.3, 0.55], [1.9, 0.78], [3.95, 1]]
  function reliefAt(d) {
    if (d <= RELIEF[0][0]) return RELIEF[0][1]
    for (let i = 1; i < RELIEF.length; i++) if (d <= RELIEF[i][0]) { const [d0, r0] = RELIEF[i - 1], [d1, r1] = RELIEF[i]; return r0 + ((d - d0) / (d1 - d0)) * (r1 - r0) }
    return 1
  }
  const top = { on: false, k: 0, polar: 1, azimuth: 0 }
  const FOCUS_LOCAL = { dist: 1.3, maxPolar: 1.15 } // carte locale : on garde l'île et ses voisines dans le cadre
  const preset = new URLSearchParams(location.search).get('dep') // ?dep=29 : arrive centré sur un département
  let focus = null // élément cliqué : { dep } ou { port }, la caméra se rapproche et le centre
  let near = false, lastFocus = null, trueLin = 0 // cran « Près » : n'a de sens qu'avec `focus`, où l'on arrive directement
  let before = { index: 1, pan: new THREE.Vector2() } // vue d'où l'élément a été touché : recliquer dessus y ramène
  // Déplacement de la carte : en vue Carte et Dedans, on fait glisser le point visé sur le plateau (deux doigts, clic droit ou Maj + glisser, flèches).
  const pan = new THREE.Vector2(), panAxis = new THREE.Vector3()
  function panBy(dx, dy) {
    if (view.index === 0 && !focus) return // vue Cube : le cube entier reste au centre
    if (focus) { pan.set(view.target.x - VIEWS[2].target[0], view.target.z - VIEWS[2].target[2]); focus = null } // on part de l'élément et on le relâche
    const base = VIEWS[view.index].target, px = (2 * view.dist * Math.tan((FOV * Math.PI) / 360)) / innerHeight
    panAxis.setFromMatrixColumn(camera.matrixWorld, 0)
    const rl = Math.hypot(panAxis.x, panAxis.z) || 1
    pan.x -= (panAxis.x / rl) * dx * px
    pan.y -= (panAxis.z / rl) * dx * px
    panAxis.setFromMatrixColumn(camera.matrixWorld, 1) // le haut de l'écran, couché sur le plateau : plus la vue est rasante, plus un pixel couvre de terrain
    const ul = Math.hypot(panAxis.x, panAxis.z) || 1, reach = (dy * px) / Math.max(0.3, ul)
    pan.x += (panAxis.x / ul) * reach
    pan.y += (panAxis.z / ul) * reach
    pan.x = Math.max(-0.5 - base[0], Math.min(0.5 - base[0], pan.x)) // le point visé ne quitte pas le plateau
    pan.y = Math.max(-0.5 - base[2], Math.min(0.5 - base[2], pan.y))
  }
  function setView(i) {
    i = Math.max(0, Math.min(VIEWS.length - 1, i))
    if (i === 0) pan.set(0, 0)
    if (i < 2) { exitLocal(); focus = null } // Cube et Carte : on relâche l'élément et on revient à la France
    near = false
    view.index = i
    ui.markView(view.index)
  }
  function step(dir) { // un cran : en arrière depuis un élément sélectionné, on le relâche et on reste sur la vue
    if (dir > 0 && focus) near = true // un élément sélectionné : on s'en approche encore d'un cran, pas plus
    else if (dir < 0 && near) near = false // on recule d'un cran, l'élément reste sélectionné
    else if (dir < 0 && focus) { focus = null; view.index = 1; ui.markView(1) } // on relâche l'élément, retour à la vue Carte de la carte en cours
    else if (dir < 0 && current !== 'france' && view.index <= 1) exitLocal() // encore un cran en arrière : retour à la France
    else setView(view.index + dir)
  }
  // Molette : un cran de molette = un cran de vue, tout de suite, quelle que soit l'amplitude envoyée par la souris.
  // Un geste de pavé tactile envoie un flot continu d'événements (inertie comprise) : il ne compte que pour un cran,
  // le suivant n'est accepté qu'après un silence.
  renderer.domElement.addEventListener('wheel', (e) => {
    e.preventDefault()
    if (!e.deltaY) return
    const now = performance.now(), quiet = now - wheelLast
    wheelLast = now
    if (quiet < WHEEL_GAP) return // suite du même geste
    step(e.deltaY < 0 ? 1 : -1)
  }, { passive: false })
  // Distance où l'élément sélectionné remplit l'écran : en largeur, son rayon tient dans la demi-largeur ; en hauteur, vu de biais,
  // sa profondeur s'écrase (cosinus de l'inclinaison) et tient dans la demi-hauteur. La plus grande des deux l'emporte.
  const focusRadius = () => (focus.dep != null ? T().radiusOf(focus.dep, ...centerOf(focus.dep)) : NEAR.port) * NEAR.fill
  function nearDist(far) {
    const r = focusRadius()
    const tan = Math.tan((FOV * Math.PI) / 360)
    const d = Math.max(r / (tan * camera.aspect), (r * Math.cos(controls.getPolarAngle())) / tan)
    return Math.min(far * 0.85, Math.max(NEAR.min, d))
  }
  function updateView(dt) {
    if (focus && view.index !== 2) { view.index = 2; ui.markView(2) } // un élément sélectionné, c'est la vue Dedans
    if (focus !== lastFocus) { lastFocus = focus; if (focus) near = true } // un élément touché : on va tout de suite au plus près
    if (!focus) near = false // l'élément relâché (vide touché, Échap, déplacement) : on revient au cran Dedans
    ui.markNear(!!focus, near)
    const v = focus && current !== 'france' ? FOCUS_LOCAL : VIEWS[view.index], k = still ? 1 : Math.min(1, dt * 3.2)
    view.dist += ((near ? nearDist(v.dist) : v.dist) - view.dist) * k
    // Vue de dessus : la même caméra monte à la verticale, nord en haut, et resserre son angle jusqu'à ne plus avoir de perspective
    // sensible (3° d'ouverture, vue de très loin). Le cadrage ne change pas : la distance suit l'angle.
    top.k += ((top.on ? 1 : 0) - top.k) * k
    if (Math.abs(top.k - (top.on ? 1 : 0)) < 0.002) top.k = top.on ? 1 : 0
    const ease = top.k * top.k * (3 - 2 * top.k)
    camera.fov = FOV + (TOP_FOV - FOV) * ease
    const dist = (view.dist * Math.tan((FOV * Math.PI) / 360)) / Math.tan((camera.fov * Math.PI) / 360)
    camera.near = Math.max(0.02, dist - 2.5)
    camera.far = dist + 12
    camera.updateProjectionMatrix()
    controls.enableRotate = !top.on
    view.maxPolar += (v.maxPolar - view.maxPolar) * k
    if (focus?.dep != null) view.goal.set(centerOf(focus.dep)[0], T().heightAt(...centerOf(focus.dep)), centerOf(focus.dep)[1])
    else if (focus) view.goal.set(data.ports[focus.port].x, MAP_Y, data.ports[focus.port].z)
    else { view.goal.set(...v.target); view.goal.x += pan.x; view.goal.z += pan.y }
    if (focus) pan.set(0, 0)
    view.target.lerp(view.goal, k)
    controls.minDistance = controls.maxDistance = dist
    if (top.k > 0) { // pendant la bascule et en vue de dessus, l'angle est tenu ; en la quittant on retrouve l'angle d'avant
      controls.minPolarAngle = controls.maxPolarAngle = top.polar + (0.0005 - top.polar) * ease
      controls.minAzimuthAngle = controls.maxAzimuthAngle = top.azimuth * (1 - ease)
    } else {
      controls.minPolarAngle = 0.25
      controls.maxPolarAngle = view.maxPolar
      controls.minAzimuthAngle = -Infinity
      controls.maxAzimuthAngle = Infinity
    }
    controls.target.copy(view.target)
  }
  controls.autoRotate = !still
  controls.autoRotateSpeed = 0.45
  controls.addEventListener('start', () => { controls.autoRotate = false })

  const islands = Object.entries(data.deps).filter(([code]) => code.length === 3).map(([, d]) => d.c)
  if (depth) shoreHalo(depth, data.grids.depth.n, ids, data.grids.ids.n, islands)
  const cube = buildCube(depth && { data: depth, n: data.grids.depth.n })
  scene.add(cube)
  // pays voisins : fichier facultatif, produit à la main par `npm run neighbors`
  const nbMeta = await fetch(`${base}neighbors.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
  const nbGrid = nbMeta && { ...nbMeta, bin: await bin(nbMeta.file) }
  // altitude réelle (vue Près) : mètres par unité de scène, d'après la projection (une unité = 1/scale degré de latitude)
  const trueFrance = data.grids.height.altMax / (111200 / data.proj.scale)
  const abroad = nbGrid && neighborAlt(nbGrid, data.grids.height.altMax)
  const france = buildTerrain({ deps: data.deps, ids, idN: data.grids.ids.n, height, hN: data.grids.height.n, outside: abroad, trueScale: trueFrance, water: !!data.grids.water })
  scene.add(france.mesh)
  // Relief fin de la vue Dedans (BD ALTI, 1024², 1 Mo) : chargé la première fois qu'on y entre, puis gardé.
  let fineLoad = null
  const wantFine = () => view.index === 2 && current === 'france' && data.grids.heightHi
  function fineTerrain(dt) {
    if (wantFine() && !fineLoad) {
      const g = data.grids.heightHi
      fineLoad = bin(g.file).then((grid) => france.setFine({ grid, n: g.n, cap: g.capMeters, altMax: data.grids.height.altMax }))
    }
    france.updateFine(dt, !!wantFine(), view.target.x, view.target.z, still)
    ultraTerrain(dt)
  }
  // Relief de l'élément sélectionné (dalles de 256², 64 Ko) : les quelques dalles autour de lui, chargées à la demande puis gardées.
  const tiles = new Map() // n° de dalle → octets ; null pendant le chargement ; vide si elle n'a pas pu venir
  if (data.grids.heightTiles) france.setTiles(data.grids.heightTiles, (k) => tiles.get(k))
  function tilesReady(cx, cz) {
    const t = data.grids.heightTiles
    let ok = true
    for (const k of france.tilesAround(cx, cz)) {
      if (!tiles.has(k)) {
        tiles.set(k, null)
        bin(`${t.dir}t-${k % t.tiles}-${Math.floor(k / t.tiles)}.bin`).then((g) => tiles.set(k, g), () => tiles.set(k, new Uint8Array(0)))
      }
      if (!tiles.get(k)) ok = false
    }
    return ok
  }
  function ultraTerrain(dt) {
    // l'élément est au centre et la caméra arrivée : sa pièce monte ; on la recalcule pour un autre élément
    const want = wantFine() && focus && data.grids.heightTiles && france.hasFine() && Math.hypot(view.target.x - view.goal.x, view.target.z - view.goal.z) < 0.004
    france.updateUltra(dt, !!(want && tilesReady(view.goal.x, view.goal.z)), view.goal.x, view.goal.z, still)
  }
  const neighbors = nbGrid ? buildNeighbors(nbGrid, data.grids.height.altMax, france, data.deps.filter((d) => d.code.length > 2).map((d) => d.c), trueFrance) : null
  if (neighbors) scene.add(neighbors)

  // Cartes : la France entière, et une carte locale par zone d'outre-mer, chargée au premier clic sur l'île.
  // Chaque carte a ses fonds de base, et des fonds détaillés (hi poly, 512²) chargés à la première demande puis gardés.
  const maps = { france: { terrain: france, depth, centers: null, hi: data.grids.depthHi && { file: data.grids.depthHi.file, fix: (g) => shoreHalo(g, data.grids.depthHi.n, ids, data.grids.ids.n, islands) } } }
  maps.france.shore = shoreDistance(ids, data.grids.ids.n, abroad && ((x, z) => abroad(x, z) >= 0))
  cube.userData.setShore(maps.france.shore)
  function depthOf(key) {
    const m = maps[key], hi = m.hi
    if (!hiPoly() || !hi) return m.depth
    if (hi.data) return hi.data
    hi.loading ??= bin(hi.file).then((g) => { hi.fix?.(g); hi.data = g; if (current === key && hiPoly()) cube.userData.setDepth?.(g) })
    return m.depth // en attendant, les fonds de base
  }
  let current = 'france', localDep = -1
  const T = () => maps[current].terrain
  const centerOf = (i) => (current === 'france' ? data.deps[i].c : maps[current].centers[data.deps[i].code])
  function shiftCamera(from, to) { // l'île reste au même endroit de l'écran : la caméra suit son déplacement d'une carte à l'autre
    const dx = to[0] - from[0], dz = to[1] - from[1]
    camera.position.x += dx; camera.position.z += dz
    view.target.x += dx; view.target.z += dz
    controls.target.copy(view.target)
  }
  function show(key) {
    T().mesh.visible = false
    current = key
    T().mesh.visible = true
    if (maps[key].depth) cube.userData.setDepth?.(depthOf(key))
    cube.userData.setShore(maps[key].shore)
    apply()
  }
  async function enterLocal(dep) {
    const code = data.deps[dep].code, key = data.local?.depZone[code]
    if (!key) return false
    if (!maps[key]) {
      const zone = data.local.zones[key], n2 = zone.n * zone.n, b = await bin(zone.file)
      const terrain = buildTerrain({ deps: data.deps, ids: b.subarray(0, n2), idN: zone.n, height: b.subarray(n2, 2 * n2), hN: zone.n, trueScale: data.grids.height.altMax / (zone.km * 1000) })
      terrain.mesh.visible = false
      scene.add(terrain.mesh)
      maps[key] = { terrain, shore: shoreDistance(b.subarray(0, n2), zone.n), depth: b.slice(2 * n2, 3 * n2), centers: zone.centers, hi: zone.hi && { file: zone.hi.file } }
    }
    const from = data.deps[dep].c
    show(key)
    shiftCamera(from, centerOf(dep))
    localDep = dep
    focus = { dep }
    return true
  }
  function exitLocal() {
    if (current === 'france') return
    const from = centerOf(localDep)
    show('france')
    shiftCamera(from, data.deps[localDep].c)
    focus = null
  }
  const poofs = buildPoofs()
  scene.add(poofs.mesh)
  const ships = buildShips(data.ports, france.isLand, poofs)
  scene.add(ships)
  // Ciel : un relevé à la fois. Changer de relevé reconstruit la couche (quelques centaines d'instances).
  let sky = null
  function setSky(i) {
    if (!data.sky) return
    if (sky) { scene.remove(sky); sky.traverse((o) => { o.geometry?.dispose(); o.material?.dispose() }) }
    let frame = skyFrame(data.sky, i)
    if (skyDemo) frame = demoSky(frame)
    sky = buildSky(frame, france.heightAt, { still, onStrike: (s) => ui.strike(s.name) })
    scene.add(sky)
    ui.setSky(frame, i)
    apply()
  }
  const lights = buildLights(scene, renderer)
  const pipeline = buildPipeline(renderer, scene, camera)

  const state = {
    cars: { on: true, year: data.years.cars.at(-1) },
    plans: { on: true, year: data.years.plans.at(-1) },
    ships: { on: true },
    sky: { on: true },
    water: { on: true },
    top: { on: new URLSearchParams(location.search).has('dessus') }, // vue de dessus ; ?dessus y arrive directement
    hi: { on: false }, // niveau de détail de toute l'application : low poly par défaut, hi poly à la demande
  }
  // Les réglages (interrupteurs, années) sont gardés dans le navigateur d'une visite à l'autre.
  const STORE = 'franceinacube.reglages'
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? '{}')
    for (const [key, s] of Object.entries(state)) {
      if (key === 'top') continue // la vue n'est pas un filtre : on arrive toujours en vue normale
      if (typeof saved[key]?.on === 'boolean') s.on = saved[key].on
      if (s.year && data.years[key]?.includes(saved[key]?.year)) s.year = saved[key].year
    }
  } catch { /* stockage indisponible ou illisible : réglages par défaut */ }
  if (new URLSearchParams(location.search).has('hipoly')) state.hi.on = true // ?hipoly : captures
  let waterLoad = null
  // Fleuves vus de près : un second dessin, plus fin, autour de l'élément sélectionné (water.js). Il prend le relais à mesure
  // que la caméra passe de la distance de la vue Dedans à celle du cran Près, et le rend quand elle recule.
  let waterNear = VIEWS[2].dist * 0.85 // distance du cran Près pour le dernier élément visé : elle sert encore pendant qu'on s'en éloigne
  function fineWater(dt) {
    const far = VIEWS[2].dist
    let aim = null
    if (focus && current === 'france' && state.water.on) {
      waterNear = nearDist(far)
      aim = { x: view.goal.x, z: view.goal.z, r: focusRadius(), px: (2 * waterNear * Math.tan((FOV * Math.PI) / 360)) / innerHeight }
    }
    const lin = Math.min(1, Math.max(0, (far - view.dist) / (far - waterNear)))
    aimWater(dt, aim, lin * lin * (3 - 2 * lin), still)
  }
  let detail = null, ready = false // ready : l'état de départ est posé, les changements suivants s'animent
  // Niveau de détail effectif : la vue Cube est toujours en low poly, quel que soit l'interrupteur.
  const hiPoly = () => state.hi.on && view.index !== 0
  function syncDetail() {
    if (detail === hiPoly()) return
    detail = hiPoly() // chaque couche qui a une version détaillée bascule ici
    ships.userData.setDetail(detail)
    france.setDetail(detail) // terrain fin : plus de sommets
    seaDetail.value = detail ? 1 : 0
    if (maps[current]?.depth) cube.userData.setDepth?.(depthOf(current))
  }
  function apply() {
    for (const m of Object.values(maps)) { m.terrain.setCars(carValues(data.deps, state.cars.year)); m.terrain.setPlans(planValues(data.deps, state.plans.year)) }
    if (state.top.on !== top.on) {
      if (state.top.on) { top.polar = controls.getPolarAngle(); top.azimuth = controls.getAzimuthalAngle(); controls.autoRotate = false }
      top.on = state.top.on
    }
    // Éteindre un calque ne coupe rien d'un coup : les navires partent dans des poufs, le reste s'efface en fondu (voir fade()).
    // fleuves et lacs : le fichier des tracés (278 Ko) n'est chargé et dessiné qu'à la première demande
    if (state.water.on && data.grids.water && !waterLoad) waterLoad = bin(data.grids.water.file).then(drawWater)
    if (!ready || still) { waterOn.value = state.water.on ? 1 : 0; carsOn.value = state.cars.on ? 1 : 0; plansOn.value = state.plans.on ? 1 : 0; skyShow.value = state.sky.on ? 1 : 0; skyGone.value = state.sky.on ? 0 : 1 }
    syncDetail()
    // les ports sont placés sur la carte de France ; éteinte à l'interrupteur, la flotte disparaît dans des poufs
    ships.userData.show(state.ships.on && current === 'france', ready && !still && current === 'france')
    if (neighbors) neighbors.visible = current === 'france' // les cartes locales ont leurs propres terres voisines
    if (sky) sky.visible = current === 'france' && (state.sky.on || skyGone.value < 1) // les stations sont celles de la métropole
    try { localStorage.setItem(STORE, JSON.stringify({ ...state, top: undefined })) } catch { /* navigation privée : on ne garde rien */ }
  }
  const ui = buildUi(data, state, apply, [...VIEWS, NEAR], (i) => { if (i < VIEWS.length) setView(i); else if (focus) near = true }, setSky)
  ui.markView(START)
  apply()
  ready = true
  if (data.sky) { // on arrive sur le dernier relevé ; ?releve=2026-12-13T06 en choisit un autre (captures)
    const want = new URLSearchParams(location.search).get('releve')
    const at = want ? data.sky.times.findIndex((t) => t.time.startsWith(want)) : -1
    setSky(at >= 0 ? at : data.sky.times.length - 1)
  }
  if (preset) { const i = data.deps.findIndex((d) => d.code === preset); if (i >= 0 && !(await enterLocal(i))) focus = { dep: i } }

  // Survol et sélection : département ou port. Au doigt il n'y a pas de survol, le toucher sélectionne directement.
  const ray = new THREE.Raycaster(), mouse = new THREE.Vector2()
  let pointer = null, down = null
  const touches = new Map()
  let pinch = 0
  let panFrom = null // dernier point du glissement en cours (souris), ou milieu des deux doigts
  function pickAt(x, y) {
    mouse.set((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1)
    ray.setFromCamera(mouse, camera)
    const ship = ships.visible ? ray.intersectObject(ships, false)[0] : null
    if (ship) return { port: ships.userData.portOf[ship.instanceId] }
    const dep = T().pick(ray.ray, current !== 'france' ? 0 : focus ? 0.004 : 0.011) // tolérance autour des petits départements, plus large vue de loin
    return dep < 0 ? null : { dep }
  }
  const card = (h) => h && (h.dep != null ? { dep: data.deps[h.dep] } : { port: data.ports[h.port] })
  function hover() {
    const h = pointer && pointer.pointerType === 'mouse' && pointer.target === renderer.domElement ? pickAt(pointer.clientX, pointer.clientY) : null
    T().hoverId.value = h?.dep != null ? h.dep + 1 : 0
    T().selectedId.value = focus?.dep != null ? focus.dep + 1 : 0
    // rien sous le pointeur : la fiche de l'élément sélectionné reste affichée, en bas à gauche
    if (h) ui.show(card(h), pointer.clientX, pointer.clientY)
    else ui.show(card(focus), 4, innerHeight)
  }
  const el = renderer.domElement
  addEventListener('pointermove', (e) => {
    pointer = e
    if (panFrom && e.pointerType === 'mouse') { panBy(e.clientX - panFrom[0], e.clientY - panFrom[1]); panFrom = [e.clientX, e.clientY] }
    if (!touches.has(e.pointerId)) return
    touches.set(e.pointerId, [e.clientX, e.clientY])
    if (touches.size === 2) { // deux doigts : glisser déplace la carte ; pincer change de vue, un cran par geste
      const [a, b] = [...touches.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1])
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
      if (panFrom) panBy(mid[0] - panFrom[0], mid[1] - panFrom[1])
      panFrom = mid
      if (!pinch) pinch = d
      else if (Math.abs(d - pinch) > 60) { step(d > pinch ? 1 : -1); pinch = d }
    }
  })
  el.addEventListener('pointerdown', (e) => {
    down = [e.clientX, e.clientY]
    if (e.pointerType === 'touch') touches.set(e.pointerId, down)
    if (touches.size > 1) down = null
    panFrom = e.pointerType === 'mouse' && (e.button === 2 || e.button === 1 || e.shiftKey) ? down : null
  })
  el.addEventListener('contextmenu', (e) => e.preventDefault())
  addEventListener('pointerup', (e) => {
    touches.delete(e.pointerId)
    pinch = 0
    panFrom = null
    // clic ou toucher sans glisser : sur un élément on s'en rapproche et on le centre ; dans le vide on le relâche
    if (e.target === el && down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) <= 6) {
      const hit = pickAt(e.clientX, e.clientY)
      // sur la carte de France, une île d'outre-mer ouvre sa carte locale : même place à l'écran, avec ses fonds et les terres voisines
      if (current === 'france' && hit?.dep != null && data.local?.depZone[data.deps[hit.dep].code]) enterLocal(hit.dep)
      else if (hit && focus && (hit.dep != null ? hit.dep === focus.dep : hit.port === focus.port)) { // le même élément : on le relâche
        focus = null // et on retrouve la vue d'où on l'avait touché, cadrage compris
        view.index = before.index; pan.copy(before.pan); ui.markView(view.index)
      } else {
        if (!focus) before = { index: view.index, pan: pan.clone() } // la vue d'avant la sélection
        focus = hit
      }
    }
    down = null
  })
  addEventListener('pointercancel', (e) => { touches.delete(e.pointerId); pinch = 0; panFrom = null })
  const ARROWS = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { if (focus) focus = null; else exitLocal() }
    else if (ARROWS[e.key]) { e.preventDefault(); panBy(...ARROWS[e.key]) }
  })

  // Fondu des calques : amorti, il répond tout de suite au doigt puis se pose en douceur (environ une demi-seconde).
  function fade(dt) {
    const to = (u, on) => { const k = Math.min(1, dt * (on ? 7 : 9)) // amorti : vif au début, très doux à la fin
      u.value += ((on ? 1 : 0) - u.value) * k; if (Math.abs(u.value - (on ? 1 : 0)) < 0.004) u.value = on ? 1 : 0 }
    to(carsOn, state.cars.on)
    to(waterOn, state.water.on)
    to(plansOn, state.plans.on)
    // ciel : une avancée linéaire de 0,9 s dans les deux sens, que chaque nuage amortit à sa façon ; chaque nuage y prend son moment et sa manière de partir (sky.js), le reste s'efface dans la première moitié
    const was = skyGone.value
    skyGone.value = Math.min(1, Math.max(0, was + (state.sky.on ? -dt : dt) / 0.9))
    const g = Math.min(1, skyGone.value / 0.6)
    skyShow.value = 1 - g * g * (3 - 2 * g) // vent, pluie, brouillard : fondu doux sur les deux premiers tiers
    if (sky && was < 1 && skyGone.value === 1) sky.visible = false // tous partis : plus rien à dessiner
  }

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight
    camera.updateProjectionMatrix()
    renderer.setSize(innerWidth, innerHeight)
  })

  const timer = new THREE.Timer()
  renderer.setAnimationLoop((now) => {
    timer.update(now) // horodatage de la boucle de rendu : performance.now() peut rester figé entre deux images
    const dt = Math.max(0, Math.min(timer.getDelta(), 0.05))
    updateView(dt)
    controls.update()
    hover()
    lights.update(dt)
    skyFade.value += ((focus && !top.on ? 0.3 : 1) - skyFade.value) * (still ? 1 : Math.min(1, dt * 3)) // de près, les nuages laissent voir l'élément ; vus de dessus, ils restent pleins
    // Relief : très amplifié vu de loin pour se lire, de moins en moins à mesure qu'on s'approche. Le ciel, posé sur le relief, suit.
    const relief = reliefAt(view.dist)
    reliefU.value = relief
    // vue Près : la terre descend à son altitude réelle, sans exagération, en un peu moins d'une seconde
    trueLin = still ? (near ? 1 : 0) : Math.min(1, Math.max(0, trueLin + (near ? dt : -dt) / 0.9))
    trueK.value = trueLin * trueLin * (3 - 2 * trueLin)
    // L'étirement se fait autour de la surface de la mer : la terre la plus basse reste hors de l'eau, les fonds dessous.
    const pivot = (o) => { o.scale.y = relief; o.position.y = MAP_Y + SEA_LEVEL * (1 - relief) } // objets dont y = 0 est la carte
    for (const m of Object.values(maps)) pivot(m.terrain.mesh)
    if (neighbors) pivot(neighbors)
    if (sky) { sky.scale.y = relief; sky.position.y = (MAP_Y + SEA_LEVEL) * (1 - relief) } // le ciel est posé en coordonnées de la scène
    sky?.userData.update(dt)
    poofs.update(dt)
    syncDetail() // la vue peut changer à la molette, au pincement, au toucher
    fineTerrain(dt)
    fade(dt)
    fineWater(dt)
    ships.userData.update()
    lights.aimShadow(view.target, view.dist * 0.42 * Math.max(1, camera.aspect))
    pipeline.render(still ? 1 : dt, hiPoly(), camera.position.distanceTo(view.target), view.dist)
  })
}

start().catch((e) => { console.error(e); fatal(`Erreur au démarrage : ${e.message}`) })

// Distance (en mailles) de chaque point d'une grille n×n à la zone `seed(i, j)` : deux passes de chanfrein, linéaire en taille de grille.
function distances(n, seed) {
  const dist = new Float32Array(n * n).fill(1e9)
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (seed(i, j)) dist[j * n + i] = 0
  const D = Math.SQRT2
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    let v = dist[j * n + i]
    if (i) v = Math.min(v, dist[j * n + i - 1] + 1)
    if (j) { v = Math.min(v, dist[(j - 1) * n + i] + 1); if (i) v = Math.min(v, dist[(j - 1) * n + i - 1] + D); if (i < n - 1) v = Math.min(v, dist[(j - 1) * n + i + 1] + D) }
    dist[j * n + i] = v
  }
  for (let j = n - 1; j >= 0; j--) for (let i = n - 1; i >= 0; i--) {
    let v = dist[j * n + i]
    if (i < n - 1) v = Math.min(v, dist[j * n + i + 1] + 1)
    if (j < n - 1) { v = Math.min(v, dist[(j + 1) * n + i] + 1); if (i < n - 1) v = Math.min(v, dist[(j + 1) * n + i + 1] + D); if (i) v = Math.min(v, dist[(j + 1) * n + i - 1] + D) }
    dist[j * n + i] = v
  }
  return dist
}

// Deux octets par point pour l'écume (cube.js) : la distance à la côte (0 = terre, 255 = SHORE_REACH et au-delà) et l'ouverture sur le large.
// `foreign(x, z)` : terre voisine, où l'eau n'est pas la mer ; l'écume ne suit pas les frontières terrestres.
function shoreDistance(ids, n, foreign) {
  const abroad = (i, j) => !!foreign?.((i + 0.5) / n - 0.5, (j + 0.5) / n - 0.5)
  const toLand = distances(n, (i, j) => ids[j * n + i] !== 0), toSea = distances(n, (i, j) => ids[j * n + i] === 0 && !abroad(i, j))
  // un lissage : sans lui, le front des vagues suivrait les marches de la grille
  const soft = toLand.slice()
  for (let j = 1; j < n - 1; j++) for (let i = 1; i < n - 1; i++) {
    const q = j * n + i
    if (toLand[q]) soft[q] = (4 * toLand[q] + 2 * (toLand[q - 1] + toLand[q + 1] + toLand[q - n] + toLand[q + n]) + toLand[q - n - 1] + toLand[q - n + 1] + toLand[q + n - 1] + toLand[q + n + 1]) / 16
  }
  // ouverture sur le large : part de mer dans un carré autour du point (table des sommes cumulées)
  const OPEN = 11, W = n + 1, sum = new Float64Array(W * W)
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) sum[(j + 1) * W + i + 1] = (ids[j * n + i] ? 0 : 1) + sum[j * W + i + 1] + sum[(j + 1) * W + i] - sum[j * W + i]
  const openAt = (i, j) => {
    const a = Math.max(0, i - OPEN), b = Math.min(n, i + OPEN + 1), c = Math.max(0, j - OPEN), d = Math.min(n, j + OPEN + 1)
    return (sum[d * W + b] - sum[c * W + b] - sum[d * W + a] + sum[c * W + a]) / ((b - a) * (d - c))
  }
  const out = new Uint8Array(n * n * 2), COASTAL = 5 // plus loin de la mer, c'est l'intérieur des terres : rien dessous, on le voit par la tranche aux frontières
  for (let q = 0; q < n * n; q++) {
    const away = soft[q] / n / SHORE_REACH
    const none = away > 0 ? away >= 1 || abroad(q % n, Math.floor(q / n)) : toSea[q] > COASTAL
    out[q * 2] = none ? 255 : Math.round(255 * away)
    out[q * 2 + 1] = Math.round(255 * openAt(q % n, Math.floor(q / n)))
  }
  return out
}

// Les îles d'outre-mer ne sont pas à leur vraie place : la profondeur mesurée sous elles est celle du golfe de Gascogne.
// On leur rend un rivage clair : la profondeur remonte vers 0 à l'approche de leur côte. Même largeur quelle que soit la grille.
function shoreHalo(depth, n, ids, idN, centers) {
  const HALO = 0.036, REACH = 0.07 // largeur du halo, rayon autour du centre d'une île (scène)
  const isLand = (i, j) => ids[Math.floor(((j + 0.5) / n) * idN) * idN + Math.floor(((i + 0.5) / n) * idN)] !== 0
  const near = (i, j) => centers.some((c) => Math.hypot(c[0] - ((i + 0.5) / n - 0.5), c[1] - ((j + 0.5) / n - 0.5)) < REACH)
  const dist = distances(n, (i, j) => isLand(i, j) && near(i, j)) // à la terre des îles
  const halo = HALO * n
  for (let q = 0; q < n * n; q++) {
    const d = dist[q]
    if (d === 0 || d >= halo || isLand(q % n, (q / n) | 0)) continue
    const t = Math.max(0, d - 1) / (halo - 1)
    depth[q] = Math.min(depth[q], Math.round(255 * t * t))
  }
}
