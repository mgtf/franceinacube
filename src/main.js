import * as THREE from 'three/webgpu'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { buildCube } from './cube.js'
import { buildTerrain } from './france.js'
import { buildNeighbors, neighborAlt } from './neighbors.js'
import { buildLights, buildPipeline } from './lights.js'
import { carValues, carsOn } from './layers/cars.js'
import { planValues, plansOn } from './layers/plans.js'
import { buildShips } from './layers/ships.js'
import { buildSky, demoSky, skyFade, skyFrame } from './layers/sky.js'
import { buildUi, fatal } from './ui.js'
import { MAP_Y } from './shared.js'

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

  const renderer = new THREE.WebGPURenderer({ antialias: true })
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
  // on arrive sur la vue Carte, celle qui sert le plus ; `?vue=cube` choisit une autre vue (captures)
  const START = ((i) => (i < 0 ? 1 : i))(VIEWS.findIndex((v) => v.name.toLowerCase() === (new URLSearchParams(location.search).get('vue') || 'carte').toLowerCase()))
  const view = { index: START, dist: VIEWS[START].dist, maxPolar: VIEWS[START].maxPolar, target: new THREE.Vector3(...VIEWS[START].target), goal: new THREE.Vector3() }
  let wheelLast = -1e9
  const WHEEL_GAP = 120 // ms de silence qui séparent deux gestes
  const FOV = 34, TOP_FOV = 3
  // amplification du relief selon la distance de la caméra : 1 = celle du maillage, prévue pour la vue Cube
  const RELIEF = [[0.66, 0.38], [1.3, 0.6], [1.9, 0.78], [3.95, 1]]
  function reliefAt(d) {
    if (d <= RELIEF[0][0]) return RELIEF[0][1]
    for (let i = 1; i < RELIEF.length; i++) if (d <= RELIEF[i][0]) { const [d0, r0] = RELIEF[i - 1], [d1, r1] = RELIEF[i]; return r0 + ((d - d0) / (d1 - d0)) * (r1 - r0) }
    return 1
  }
  const top = { on: false, k: 0, polar: 1, azimuth: 0 }
  const FOCUS_LOCAL = { dist: 1.3, maxPolar: 1.15 } // carte locale : on garde l'île et ses voisines dans le cadre
  const preset = new URLSearchParams(location.search).get('dep') // ?dep=29 : arrive centré sur un département
  let focus = null // élément cliqué : { dep } ou { port }, la caméra se rapproche et le centre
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
    view.index = i
    ui.markView(view.index)
  }
  function step(dir) { // un cran : en arrière depuis un élément sélectionné, on le relâche et on reste sur la vue
    if (dir < 0 && focus) { focus = null; view.index = 1; ui.markView(1) } // on relâche l'élément, retour à la vue Carte de la carte en cours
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
  function updateView(dt) {
    if (focus && view.index !== 2) { view.index = 2; ui.markView(2) } // un élément sélectionné, c'est la vue Dedans
    const v = focus && current !== 'france' ? FOCUS_LOCAL : VIEWS[view.index], k = still ? 1 : Math.min(1, dt * 3.2)
    view.dist += (v.dist - view.dist) * k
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

  if (depth) shoreHalo(depth, data.grids.depth.n, ids, data.grids.ids.n, Object.entries(data.deps).filter(([code]) => code.length === 3).map(([, d]) => d.c))
  const cube = buildCube(depth && { data: depth, n: data.grids.depth.n })
  scene.add(cube)
  // pays voisins : fichier facultatif, produit à la main par `npm run neighbors`
  const nbMeta = await fetch(`${base}neighbors.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
  const nbGrid = nbMeta && { ...nbMeta, bin: await bin(nbMeta.file) }
  const france = buildTerrain({ deps: data.deps, ids, idN: data.grids.ids.n, height, hN: data.grids.height.n, outside: nbGrid && neighborAlt(nbGrid, data.grids.height.altMax) })
  scene.add(france.mesh)
  const neighbors = nbGrid ? buildNeighbors(nbGrid, data.grids.height.altMax, france, data.deps.filter((d) => d.code.length > 2).map((d) => d.c)) : null
  if (neighbors) scene.add(neighbors)

  // Cartes : la France entière, et une carte locale par zone d'outre-mer, chargée au premier clic sur l'île.
  const maps = { france: { terrain: france, depth, centers: null } }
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
    if (maps[key].depth) cube.userData.setDepth?.(maps[key].depth)
    apply()
  }
  async function enterLocal(dep) {
    const code = data.deps[dep].code, key = data.local?.depZone[code]
    if (!key) return false
    if (!maps[key]) {
      const zone = data.local.zones[key], n2 = zone.n * zone.n, b = await bin(zone.file)
      const terrain = buildTerrain({ deps: data.deps, ids: b.subarray(0, n2), idN: zone.n, height: b.subarray(n2, 2 * n2), hN: zone.n })
      terrain.mesh.visible = false
      scene.add(terrain.mesh)
      maps[key] = { terrain, depth: b.slice(2 * n2, 3 * n2), centers: zone.centers }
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
  const ships = buildShips(data.ports, france.isLand)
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
  const lights = buildLights(scene)
  const pipeline = buildPipeline(renderer, scene, camera)

  const state = {
    cars: { on: true, year: data.years.cars.at(-1) },
    plans: { on: true, year: data.years.plans.at(-1) },
    ships: { on: true },
    sky: { on: true },
    top: { on: new URLSearchParams(location.search).has('dessus') }, // vue de dessus ; ?dessus y arrive directement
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
  function apply() {
    for (const m of Object.values(maps)) { m.terrain.setCars(carValues(data.deps, state.cars.year)); m.terrain.setPlans(planValues(data.deps, state.plans.year)) }
    if (state.top.on !== top.on) {
      if (state.top.on) { top.polar = controls.getPolarAngle(); top.azimuth = controls.getAzimuthalAngle(); controls.autoRotate = false }
      top.on = state.top.on
    }
    carsOn.value = state.cars.on ? 1 : 0
    plansOn.value = state.plans.on ? 1 : 0
    ships.visible = state.ships.on && current === 'france' // les ports sont placés sur la carte de France
    if (neighbors) neighbors.visible = current === 'france' // les cartes locales ont leurs propres terres voisines
    if (sky) sky.visible = state.sky.on && current === 'france' // les stations sont celles de la métropole
    try { localStorage.setItem(STORE, JSON.stringify({ ...state, top: undefined })) } catch { /* navigation privée : on ne garde rien */ }
  }
  const ui = buildUi(data, state, apply, VIEWS, (i) => setView(i), setSky)
  ui.markView(START)
  apply()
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
      else focus = hit
    }
    down = null
  })
  addEventListener('pointercancel', (e) => { touches.delete(e.pointerId); pinch = 0; panFrom = null })
  const ARROWS = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { if (focus) focus = null; else exitLocal() }
    else if (ARROWS[e.key]) { e.preventDefault(); panBy(...ARROWS[e.key]) }
  })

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
    for (const m of Object.values(maps)) m.terrain.mesh.scale.y = relief
    if (neighbors) neighbors.scale.y = relief
    if (sky) { sky.scale.y = relief; sky.position.y = MAP_Y * (1 - relief) } // même étirement que le terrain, autour du niveau de la mer
    sky?.userData.update(dt)
    pipeline.render()
  })
}

start().catch((e) => { console.error(e); fatal(`Erreur au démarrage : ${e.message}`) })

// Les îles d'outre-mer ne sont pas à leur vraie place : la profondeur mesurée sous elles est celle du golfe de Gascogne.
// On leur rend un rivage clair : la profondeur remonte vers 0 à l'approche de leur côte.
function shoreHalo(depth, n, ids, idN, centers) {
  const REACH = 0.07, HALO = 7 // rayon de recherche autour du centre (scène), largeur du halo (mailles)
  const isLand = (i, j) => ids[Math.floor(((j + 0.5) / n) * idN) * idN + Math.floor(((i + 0.5) / n) * idN)] !== 0
  const land = [], box = []
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = (i + 0.5) / n - 0.5, z = (j + 0.5) / n - 0.5
    if (!centers.some((c) => Math.hypot(c[0] - x, c[1] - z) < REACH + HALO / n)) continue
    if (isLand(i, j)) land.push(i, j)
    else box.push(i, j)
  }
  for (let q = 0; q < box.length; q += 2) {
    let d = HALO
    for (let k = 0; k < land.length && d > 1; k += 2) d = Math.min(d, Math.hypot(land[k] - box[q], land[k + 1] - box[q + 1]))
    const t = (d - 1) / (HALO - 1), at = box[q + 1] * n + box[q]
    depth[at] = Math.min(depth[at], Math.round(255 * t * t))
  }
}
