import * as THREE from 'three/webgpu'
import { attribute, cameraPosition, color, float, vec2, vec3, abs, dot, floor, fract, fwidth, mix, normalFlat, step, smoothstep, texture, transformNormalToView, uniform, positionWorld, positionLocal, max, normalize, pow } from 'three/tsl'
import { MAP_Y, bitmap, bitmapSoft, trueK, trueHeight, trueHeightJs, SUN_DIR } from './shared.js'
import { plansGlow } from './layers/plans.js'
import { carsOn, CAR_COLORS } from './layers/cars.js'
import { waterOver } from './layers/water.js'

const DPR = Math.min(devicePixelRatio, 2) // densité de l'écran, comme le moteur de rendu : les traits se règlent en pixels « logiques »
const SEG = 191 // 192×192 sommets, ~73 000 triangles : budget mobile
const BASE = 0.006, SEA_FLOOR = -0.01
const RELIEF = 0.2, RELIEF_POW = 0.8 // relief volontairement amplifié : le fond de carte doit se lire d'un coup d'œil

const FOREIGN = 255 // terre voisine, hors de France : dessinée, mais sans donnée ni sélection

// Terrain fin de la vue Dedans : une pièce carrée autour du point visé, posée sur les lignes du maillage de base.
const FINE_CELLS = 100 // côté de la pièce, en mailles du maillage de base (~0,52 de la scène, ~680 km)
const FINE_DENS = [3, 4] // sommets par maille de base, low poly / hi poly : 301² ou 401² sommets, ~2,3 ou ~1,7 km entre deux
const FINE_EDGE = 0.06 // sur ce bord, le relief fin rejoint le maillage de base : pas de couture
const FINE_MOVE = 0.08 // le point visé s'éloigne d'autant du centre de la pièce : on la recentre
// Le relief fin garde la forme d'ensemble du maillage de base et lui ajoute le détail mesuré (vallées, crêtes),
// moins amplifié : à l'amplification de la vue Dedans, le détail entier ferait des aiguilles.
const FINE_DETAIL = 0.4, FINE_BLUR = 4 // part du détail gardée ; rayon (mailles fines) de ce qui compte comme « forme d'ensemble »
// Vue Dedans avec un élément sélectionné : une pièce encore plus fine autour de lui, posée sur les lignes de la pièce fine.
// Elle ajoute le détail des dalles (~320 m) à ce que montre la pièce fine, avec la même atténuation.
const ULTRA_CELLS = 30 // côté, en mailles du maillage de base (~0,16 de la scène, ~205 km)
const ULTRA_DENS = [10, 13] // sommets par maille de base, low poly / hi poly : 301² ou 391² sommets, ~0,7 ou ~0,5 km entre deux
const ULTRA_EDGE = 0.015 // bord où la pièce rejoint la pièce fine
const ULTRA_DETAIL = 0.8

// Un fond de carte : un seul maillage de terrain. Altitude = relief réel amplifié, départements = texture d'identifiants.
// Sert pour la France entière comme pour les cartes locales d'outre-mer.
// altitude normalisée (1 = le plus haut point de la carte de France) → hauteur du maillage ; sert aussi au relief des pays voisins
export const reliefHeight = (a) => BASE + Math.pow(Math.max(0, a), RELIEF_POW) * RELIEF

// `outside(x, z)` : altitude normalisée de la terre voisine en ce point, ou -1. Là, le terrain ne plonge pas en falaise :
// il se prolonge à la hauteur du voisin et s'arrête net sur la frontière.
// `trueScale` : unités de scène pour l'altitude normalisée 1 (altitude maximale en mètres ÷ mètres par unité) ; 0 = pas d'altitude réelle
// `water` : la carte porte les fleuves et les lacs (France seulement)
export function buildTerrain({ deps, ids, idN: ID_N, height, hN: H_N, outside = null, trueScale = 0, water = false }) {
  const data = { deps }

  const idAt = (x, z) => {
    const i = Math.floor((x + 0.5) * ID_N), j = Math.floor((z + 0.5) * ID_N)
    return i < 0 || j < 0 || i >= ID_N || j >= ID_N ? 0 : ids[j * ID_N + i]
  }
  // Terre ou mer pour les pièces fines, avec la même courbe que les limites dessinées par le shader : la côte n'est plus un escalier.
  // La terre déborde un peu de la courbe, pour porter le trait de la sélection. Contre un pays voisin, la frontière reste celle de la grille.
  const COAST = 0.35
  const solidAt = (x, z) => {
    const px = 1 / ID_N, id = idAt(x, z)
    let same = true, foreign = false
    const near = []
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const n = idAt(x + a * px, z + b * px); near.push(n); if (!n !== !id) same = false }
    if (same) return !!id
    if (outside) for (let q = 0; q < 9 && !foreign; q++) if (!near[q]) foreign = outside(x + ((q % 3) - 1) * px, z + (Math.floor(q / 3) - 1) * px) >= 0
    if (foreign) return !!id
    const fx = (x + 0.5) * ID_N, fz = (z + 0.5) * ID_N, u = fx - Math.floor(fx), v = fz - Math.floor(fz)
    const w = (t) => [0.5 * (1 - t) * (1 - t), 0.75 - (t - 0.5) * (t - 0.5), 0.5 * t * t], wx = w(u), wz = w(v)
    let share = 0
    for (let q = 0; q < 9; q++) if (near[q]) share += wx[q % 3] * wz[Math.floor(q / 3)]
    return share > COAST
  }
  const altAt = (x, z) => { // altitude normalisée 0..1, bilinéaire
    const fx = Math.min(H_N - 1.001, Math.max(0, (x + 0.5) * H_N - 0.5)), fz = Math.min(H_N - 1.001, Math.max(0, (z + 0.5) * H_N - 0.5))
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j
    const h = (a, b) => height[b * H_N + a]
    return (h(i, j) * (1 - u) * (1 - v) + h(i + 1, j) * u * (1 - v) + h(i, j + 1) * (1 - u) * v + h(i + 1, j + 1) * u * v) / 255
  }
  const groundAt = (x, z) => { // hauteur locale du terrain (avant l'échelle d'entrée)
    const id = idAt(x, z)
    return id ? BASE + Math.pow(altAt(x, z), RELIEF_POW) * RELIEF : SEA_FLOOR
  }

  const geo = new THREE.PlaneGeometry(1, 1, SEG, SEG).rotateX(-Math.PI / 2)
  const pos = geo.attributes.position
  const aAlt = new Float32Array(pos.count), aLand = new Float32Array(pos.count), aOut = new Float32Array(pos.count), outAlt = new Float32Array(pos.count)
  for (let k = 0; k < pos.count; k++) {
    aLand[k] = idAt(pos.getX(k), pos.getZ(k)) ? 1 : 0
    outAlt[k] = !aLand[k] && outside ? outside(pos.getX(k), pos.getZ(k)) : -1
    aOut[k] = outAlt[k] >= 0 ? 1 : 0
    aAlt[k] = aLand[k] ? altAt(pos.getX(k), pos.getZ(k)) : aOut[k] ? Math.min(1, outAlt[k]) : 0
  }
  geo.setAttribute('aOut', new THREE.BufferAttribute(aOut, 1))
  geo.setAttribute('aLand', new THREE.BufferAttribute(aLand, 1))
  geo.setAttribute('aAlt', new THREE.BufferAttribute(aAlt, 1))
  // (hauteur de base, poids du relief fin, altitude de base, maillage de base ?) : voir le terrain fin plus bas
  geo.setAttribute('aFine', new THREE.BufferAttribute(new Float32Array(pos.count * 4).map((_, q) => (q % 4 === 3 ? 1 : 0)), 4))
  // (hauteur de la pièce fine, son altitude, poids du relief de la pièce de l'élément, pièce de l'élément ?)
  geo.setAttribute('aUltra', new THREE.BufferAttribute(new Float32Array(pos.count * 4), 4))
  const mainY = new Float32Array(pos.count)
  function reshape() {
    for (let k = 0; k < pos.count; k++) { mainY[k] = aOut[k] ? reliefHeight(outAlt[k]) : groundAt(pos.getX(k), pos.getZ(k)); pos.setY(k, mainY[k]) }
    pos.needsUpdate = true
    geo.computeBoundingSphere()
  }
  reshape()

  // Textures de données : identifiant de département par pixel, et une valeur par département (plans de mobilité).
  const idTex = new THREE.DataTexture(ids, ID_N, ID_N, THREE.RedFormat)
  idTex.magFilter = idTex.minFilter = THREE.NearestFilter
  idTex.needsUpdate = true
  const values = new Uint8Array(256 * 4)
  const valueTex = new THREE.DataTexture(values, 256, 1, THREE.RGBAFormat)
  valueTex.magFilter = valueTex.minFilter = THREE.NearestFilter
  valueTex.needsUpdate = true

  const hoverId = uniform(0), selectedId = uniform(0) // index + 1, 0 = aucun
  const uvMap = positionWorld.xz.add(0.5)
  const px = 1 / ID_N
  // La grille des identifiants est grossière (~2,5 km) : lue telle quelle, chaque limite serait un escalier. On lit les neuf points
  // voisins et on donne à chaque département sa part, pondérée par la distance (spline quadratique) : le plus présent l'emporte,
  // et la limite, là où les parts s'égalent, devient une courbe.
  const cell = floor(uvMap.div(px)), f = fract(uvMap.div(px)), g = f.oneMinus()
  const idNear = (i, j) => texture(idTex, cell.add(vec2(i + 0.5, j + 0.5)).mul(px)).r.mul(255)
  const rows = [-1, 0, 1].map((j) => vec3(idNear(-1, j), idNear(0, j), idNear(1, j)).toVar())
  const spline = (lo, mid, hi) => vec3(lo.mul(lo).mul(0.5), float(0.75).sub(mid.mul(mid)), hi.mul(hi).mul(0.5))
  const wx = spline(g.x, f.x.sub(0.5), f.x).toVar(), wz = spline(g.y, f.y.sub(0.5), f.y).toVar()
  const shareOf = (c) => dot(wz, vec3(...rows.map((r) => dot(wx, step(abs(r.sub(c)), vec3(0.5))))))
  const west = f.x.lessThan(0.5), north = f.y.lessThan(0.5)
  const sideOf = (r) => west.select(r.x, r.z)
  const rivals = [rows[1].y, sideOf(rows[1]), north.select(rows[0].y, rows[2].y), north.select(sideOf(rows[0]), sideOf(rows[2]))]
  let best = vec2(rivals[0], shareOf(rivals[0]).mul(step(0.5, rivals[0]))).toVar() // (identifiant, part) ; la mer ne l'emporte jamais sur une terre
  for (const r of rivals.slice(1)) { const c = vec2(r, shareOf(r).mul(step(0.5, r))).toVar(); best = c.y.greaterThan(best.y).select(c, best).toVar() }
  const id = best.x
  // Distance à une limite, en points de la grille et en pixels d'écran : un trait garde une largeur fine à l'écran, sans jamais dépasser celle de la grille.
  const edgeDist = (s) => { const d = abs(s.sub(0.5)); return { cells: d.div(0.75), pixels: d.div(max(fwidth(s), 1e-4)).div(DPR) } }
  const line = (e, cells, pixels) => smoothstep(cells * 0.6, cells, e.cells).oneMinus().mul(smoothstep(pixels - 1, pixels, e.pixels).oneMinus())
  const border = line(edgeDist(best.y), 0.75, 2.2) // limite de département ou trait de côte
  const isHover = float(1).sub(step(0.5, abs(id.sub(hoverId)))), isSel = float(1).sub(step(0.5, abs(id.sub(selectedId))))
  // Contour de la sélection : la courbe où sa part passe par la moitié, donc un trait fermé et continu, côte comprise.
  // Un liseré sombre plus large le détache des terrains clairs.
  const selEdge = edgeDist(shareOf(selectedId)), hasSel = step(0.5, selectedId)
  const selLine = line(selEdge, 0.6, 3).mul(hasSel), selHalo = line(selEdge, 0.66, 7).mul(hasSel)
  const value = texture(valueTex, vec2(id.add(0.5).div(256), 0.5))
  const plan = value.r

  // Habillage : une rampe d'altitude (prairie → blé → terre → roche → neige) et le bitmap, rien d'autre.
  // Terrain fin : t = 1 sur le maillage de base ; sur la pièce fine, le relief détaillé monte doucement (fineK) depuis celui de base.
  // Sur la pièce de l'élément, la même chose un cran plus loin : elle part de ce que montre la pièce fine et monte (ultraK) vers le sien.
  const fineAttr = attribute('aFine', 'vec4'), ultraAttr = attribute('aUltra', 'vec4'), fineK = uniform(0), ultraK = uniform(0)
  const isUltra = ultraAttr.w, altOwn = attribute('aAlt', 'float')
  const t = max(fineAttr.w, fineAttr.y.mul(fineK)), tU = ultraAttr.z.mul(ultraK).mul(isUltra)
  const a = mix(mix(fineAttr.z, mix(altOwn, ultraAttr.y, isUltra), t), altOwn, tU)
  let ramp = mix(color(0x4f9a46), color(0x9aa850), smoothstep(0.02, 0.1, a))
  ramp = mix(ramp, color(0x8d7a52), smoothstep(0.1, 0.26, a))
  ramp = mix(ramp, color(0x8f8f8a), smoothstep(0.26, 0.42, a))
  ramp = mix(ramp, color(0xdfe6ea), smoothstep(0.42, 0.6, a))
  // Rivage : entre un sommet de terre et un sommet de mer, le terrain plonge. Sable puis fond marin, sans trait ni réseau.
  const land = attribute('aLand', 'float')
  const out = attribute('aOut', 'float'), nearOut = step(0.02, out) // contre une terre voisine : ni plage ni falaise
  const inland = max(smoothstep(0.8, 1, land), nearOut)
  const shore = mix(color(0x0b3344), color(0xcbb983), smoothstep(0.35, 0.8, land))
  const patches = texture(bitmapSoft, positionWorld.xz.mul(5.5)).g
  const pixel = texture(bitmap, positionWorld.xz.mul(44)).r

  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0, flatShading: true })
  // Vue Près : la terre (France et voisins) descend à sa vraie hauteur ; la mer garde son fond
  const yShown = mix(mix(fineAttr.x, mix(positionLocal.y, ultraAttr.x, isUltra), t), positionLocal.y, tU)
  const yTrue = trueHeight(a, trueScale), landish = step(0.5, max(land, out))
  mat.positionNode = vec3(positionLocal.x, trueScale ? mix(yShown, yTrue, trueK.mul(landish)) : yShown, positionLocal.z)
  // sous la pièce fine, le maillage de base s'efface (ombre comprise) ; sous la pièce de l'élément, la pièce fine.
  // La bordure se recouvre à peine, à hauteur égale.
  const cut = uniform(new THREE.Vector4(9, 9, 9, 9)), cutU = uniform(new THREE.Vector4(9, 9, 9, 9)), pw = positionWorld.xz
  const inside = (c) => step(c.x, pw.x).mul(step(pw.x, c.z)).mul(step(c.y, pw.y)).mul(step(pw.y, c.w))
  const hidden = inside(cut).mul(fineAttr.w).add(inside(cutU).mul(fineAttr.w.oneMinus()).mul(isUltra.oneMinus()))
  mat.maskNode = hidden.lessThan(0.5)
  // Voitures : la teinte du département recouvre la couleur d'altitude ; le relief reste lisible par l'éclairage.
  const tint = mix(color(CAR_COLORS[0]), color(CAR_COLORS[1]), value.g)
  const foreign = step(FOREIGN - 0.5, id)
  // Matière : la roche affleure sur les pentes, et un grain de relief creuse la lumière de près (il s'efface de loin, où il scintillerait).
  const tinted = value.b.mul(carsOn).mul(0.82)
  const steep = smoothstep(0.25, 0.75, normalFlat.dot(transformNormalToView(vec3(0, 1, 0))).oneMinus())
  const rock = mix(ramp, mix(color(0x5f564b), color(0x8b8780), smoothstep(0.1, 0.5, a)), steep.mul(0.55))
  const toEye = cameraPosition.sub(positionWorld), closeUp = smoothstep(0.35, 1.1, toEye.length()).oneMinus()
  const bump = (k, turn) => texture(bitmapSoft, vec2(positionWorld.x.mul(turn).sub(positionWorld.z), positionWorld.x.add(positionWorld.z.mul(turn))).mul(k)).rg.sub(0.52)
  const tilt = bump(37, 0.62).add(bump(97, -0.41)).mul(closeUp).mul(smoothstep(0.02, 0.3, a).mul(0.45).add(0.12))
  // Neige : de rares cristaux renvoient la lumière droit vers l'œil. Fixes au sol, ils ne s'allument que quand la caméra bouge.
  const crystal = positionWorld.xz.mul(2600), flake = texture(bitmap, floor(crystal).add(0.5).div(8)).rgb
  const glint = pow(max(dot(normalize(flake.sub(0.5).add(vec3(0, 0.55, 0))), normalize(normalize(toEye).add(vec3(...SUN_DIR.toArray())))), 0), 90)
  const sparkle = glint.mul(smoothstep(0.12, 0.38, fract(crystal).sub(0.5).length()).oneMinus()).mul(smoothstep(0.42, 0.6, a)).mul(tinted.oneMinus()).mul(smoothstep(0.5, 1.6, toEye.length()).oneMinus())
  const surface = mix(mix(rock, tint, tinted), color(0x6d6f68), foreign)
  // Fleuves et lacs : l'eau recouvre la couleur du sol (et la teinte des départements), et brille un peu
  const wet = water ? waterOver(surface) : null
  const bumped = normalize(normalFlat.add(transformNormalToView(vec3(tilt.x, 1, tilt.y))).sub(transformNormalToView(vec3(0, 1, 0))))
  mat.normalNode = bumped
  if (wet) {
    mat.roughnessNode = wet.roughness
    mat.normalNode = normalize(mix(bumped, transformNormalToView(vec3(0, 1, 0)), wet.wet.mul(0.85))) // l'eau est plane : pas de facettes du terrain dans son reflet
  }
  const ground = (wet ? wet.color : surface).mul(patches.mul(0.2).add(0.88)).mul(pixel.mul(0.06).add(0.97)).mul(mix(1, 0.55, border)).mul(isHover.mul(0.25).add(isSel.mul(0.22)).add(1))
  mat.colorNode = mix(shore, ground, inland).mul(mix(1, 0.25, selHalo))
  mat.emissiveNode = plansGlow(plan).mul(0.75).mul(inland).mul(selHalo.oneMinus()).add(color(0xffffff).mul(selLine.mul(1.1))).add(color(0xf2f8ff).mul(sparkle.mul(inland).mul(1.4)))

  if (outside) { // la France s'arrête sur la frontière : au-delà, c'est le fil de fer des voisins
    mat.opacityNode = float(1).sub(nearOut.mul(float(1).sub(step(0.5, land))))
    mat.alphaTest = 0.5
  }

  const mesh = new THREE.Mesh(geo, mat)
  mesh.position.y = MAP_Y
  mesh.castShadow = mesh.receiveShadow = true

  // ---------- Terrain fin (vue Dedans) ----------
  // Une grille d'altitude détaillée (BD ALTI), chargée à la première demande. La pièce est un enfant du maillage de base :
  // même échelle de relief, même matériau. Son bord suit le maillage de base, son centre le relief fin.
  const W1 = SEG + 1
  // Une grille de sommets (x0, z0, côté, mailles) : les trois sommets du triangle qui contient (x, z) et leurs poids,
  // pour lire n'importe quelle valeur par sommet exactement comme le maillage l'affiche (même diagonale).
  const tri = [0, 0, 0, 0, 0, 0]
  function triOf(x0, z0, size, seg, x, z) {
    const W = seg + 1
    const fx = Math.min(seg - 1e-6, Math.max(0, ((x - x0) / size) * seg)), fz = Math.min(seg - 1e-6, Math.max(0, ((z - z0) / size) * seg))
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j
    const k = j * W + i
    if (u + v <= 1) { tri[0] = k; tri[1] = k + 1; tri[2] = k + W; tri[3] = 1 - u - v; tri[4] = u; tri[5] = v }
    else { tri[0] = k + W + 1; tri[1] = k + W; tri[2] = k + 1; tri[3] = u + v - 1; tri[4] = 1 - u; tri[5] = 1 - v }
    return tri
  }
  const atTri = (arr, k = 1, o = 0) => arr[tri[0] * k + o] * tri[3] + arr[tri[1] * k + o] * tri[4] + arr[tri[2] * k + o] * tri[5]
  const meshAt = (arr, x, z) => { triOf(-0.5, -0.5, 1, SEG, x, z); return atTri(arr) } // valeur du maillage de base en (x, z)
  const fine = { grid: null, raw: null, dec: null, n: 0, dens: FINE_DENS[0], mesh: null, x0: 0, z0: 0, size: FINE_CELLS / SEG, lin: 0, want: false }
  const bilinear = (g, n, x, z) => {
    const fx = Math.min(n - 1.001, Math.max(0, (x + 0.5) * n - 0.5)), fz = Math.min(n - 1.001, Math.max(0, (z + 0.5) * n - 0.5))
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j
    return g[j * n + i] * (1 - u) * (1 - v) + g[j * n + i + 1] * u * (1 - v) + g[(j + 1) * n + i] * (1 - u) * v + g[(j + 1) * n + i + 1] * u * v
  }
  const fineAlt = (x, z) => bilinear(fine.grid, fine.n, x, z) // altitude normalisée affichée par la pièce fine
  const smooth = (d) => { const e = Math.min(1, Math.max(0, d)); return e * e * (3 - 2 * e) }
  const edgeIn = (p, edge, x, z) => smooth(Math.min(x - p.x0, p.x0 + p.size - x, z - p.z0, p.z0 + p.size - z) / edge) // 0 sur le bord d'une pièce
  const edgeOf = (x, z) => edgeIn(fine, FINE_EDGE, x, z)
  function placeFine(cx, cz) {
    const i0 = Math.min(SEG - FINE_CELLS, Math.max(0, Math.round((cx + 0.5) * SEG - FINE_CELLS / 2)))
    const j0 = Math.min(SEG - FINE_CELLS, Math.max(0, Math.round((cz + 0.5) * SEG - FINE_CELLS / 2)))
    fine.x0 = -0.5 + i0 / SEG; fine.z0 = -0.5 + j0 / SEG
    const seg = FINE_CELLS * fine.dens
    if (!fine.mesh || fine.mesh.userData.seg !== seg) {
      if (fine.mesh) { mesh.remove(fine.mesh); fine.mesh.geometry.dispose() }
      const g = new THREE.PlaneGeometry(1, 1, seg, seg).rotateX(-Math.PI / 2)
      const m = g.attributes.position.count
      for (const [name, size] of [['aOut', 1], ['aLand', 1], ['aAlt', 1], ['aFine', 4], ['aUltra', 4]]) g.setAttribute(name, new THREE.BufferAttribute(new Float32Array(m * size), size))
      fine.mesh = new THREE.Mesh(g, mat)
      fine.mesh.castShadow = fine.mesh.receiveShadow = true
      fine.mesh.userData.seg = seg
      mesh.add(fine.mesh)
    }
    const g = fine.mesh.geometry, P = g.attributes.position, A = g.attributes
    for (let q = 0; q < P.count; q++) {
      const x = fine.x0 + ((q % (seg + 1)) / seg) * fine.size, z = fine.z0 + (Math.floor(q / (seg + 1)) / seg) * fine.size
      const w = edgeOf(x, z), id = solidAt(x, z)
      const out = !id && outside ? outside(x, z) : -1
      const alt = id ? fineAlt(x, z) : out >= 0 ? Math.min(1, out) : 0
      const y = out >= 0 ? reliefHeight(out) : id ? BASE + Math.pow(alt, RELIEF_POW) * RELIEF : SEA_FLOOR
      P.setXYZ(q, x, y, z)
      A.aLand.array[q] = meshAt(aLand, x, z) * (1 - w) + (id ? 1 : 0) * w
      A.aOut.array[q] = meshAt(aOut, x, z) * (1 - w) + (out >= 0 ? 1 : 0) * w
      A.aAlt.array[q] = alt
      A.aFine.array.set([meshAt(mainY, x, z), w, meshAt(aAlt, x, z), 0], q * 4)
    }
    for (const a of Object.values(A)) a.needsUpdate = true
    g.computeBoundingSphere()
    const e = 0.0005
    cut.value.set(fine.x0 + e, fine.z0 + e, fine.x0 + fine.size - e, fine.z0 + fine.size - e)
    if (ultra.mesh?.visible) placeUltra(ultra.cx, ultra.cz) // elle repose sur la pièce fine : on la repose avec
  }
  const fineGround = (x, z) => { // hauteur affichée sur la pièce fine (sélection)
    const id = idAt(x, z), w = edgeOf(x, z) * fineK.value
    const hi = id ? BASE + Math.pow(fineAlt(x, z), RELIEF_POW) * RELIEF : SEA_FLOOR
    return meshAt(mainY, x, z) * (1 - w) + hi * w
  }
  const inPiece = (p, x, z) => p.mesh?.visible && x > p.x0 && x < p.x0 + p.size && z > p.z0 && z < p.z0 + p.size

  // ---------- Pièce de l'élément sélectionné (vue Dedans) ----------
  // Des dalles de relief encore plus fin (~320 m), chargées autour de l'élément. On n'en garde que l'écart avec la grille fine,
  // atténué comme elle : ajouté à ce que montre la pièce fine, il dessine les petites vallées sans faire d'aiguilles.
  const ultra = { meta: null, tile: null, dens: ULTRA_DENS[0], mesh: null, x0: 0, z0: 0, size: 0, cx: 9, cz: 9, lin: 0 }
  const tileVal = (gi, gj) => { // valeur décodée d'une maille des dalles, ou -1 si la dalle manque
    const { tiles, n } = ultra.meta, k = Math.floor(gj / n) * tiles + Math.floor(gi / n)
    const t = ultra.tile(k)
    return t?.length ? fine.dec[t[(gj % n) * n + (gi % n)]] : -1
  }
  const resAt = (x, z) => { // détail des dalles en (x, z) : leur altitude moins celle, brute, de la grille fine
    const id = idAt(x, z)
    if (!id || id === FOREIGN || !ultra.meta) return 0
    const G = ultra.meta.tiles * ultra.meta.n
    const fx = Math.min(G - 1.001, Math.max(0, (x + 0.5) * G - 0.5)), fz = Math.min(G - 1.001, Math.max(0, (z + 0.5) * G - 0.5))
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j
    const a = tileVal(i, j), b = tileVal(i + 1, j), c = tileVal(i, j + 1), d = tileVal(i + 1, j + 1)
    if (a < 0 || b < 0 || c < 0 || d < 0) return 0
    return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v - bilinear(fine.raw, fine.n, x, z)
  }
  const ultraAlt = (x, z) => Math.max(0, fineAlt(x, z) + resAt(x, z) * ULTRA_DETAIL)
  function placeUltra(cx, cz) {
    // posée sur les lignes de la pièce fine et tout entière dedans : son bord suit exactement les triangles de la pièce fine
    const fSeg = FINE_CELLS * fine.dens, cell = fine.size / fSeg, cells = ULTRA_CELLS * fine.dens
    const u0 = Math.min(fSeg - cells, Math.max(0, Math.round((cx - fine.x0) / cell - cells / 2)))
    const v0 = Math.min(fSeg - cells, Math.max(0, Math.round((cz - fine.z0) / cell - cells / 2)))
    Object.assign(ultra, { cx, cz, x0: fine.x0 + u0 * cell, z0: fine.z0 + v0 * cell, size: cells * cell })
    const seg = ULTRA_CELLS * ultra.dens
    if (!ultra.mesh || ultra.mesh.userData.seg !== seg) {
      if (ultra.mesh) { mesh.remove(ultra.mesh); ultra.mesh.geometry.dispose() }
      const g = new THREE.PlaneGeometry(1, 1, seg, seg).rotateX(-Math.PI / 2)
      const m = g.attributes.position.count
      for (const [name, size] of [['aOut', 1], ['aLand', 1], ['aAlt', 1], ['aFine', 4], ['aUltra', 4]]) g.setAttribute(name, new THREE.BufferAttribute(new Float32Array(m * size), size))
      ultra.mesh = new THREE.Mesh(g, mat)
      ultra.mesh.castShadow = ultra.mesh.receiveShadow = true
      ultra.mesh.userData.seg = seg
      mesh.add(ultra.mesh)
    }
    const F = fine.mesh.geometry.attributes, FP = F.position.array
    const g = ultra.mesh.geometry, P = g.attributes.position, A = g.attributes
    for (let q = 0; q < P.count; q++) {
      const x = ultra.x0 + ((q % (seg + 1)) / seg) * ultra.size, z = ultra.z0 + (Math.floor(q / (seg + 1)) / seg) * ultra.size
      const w = edgeIn(ultra, ULTRA_EDGE, x, z), id = solidAt(x, z)
      const out = !id && outside ? outside(x, z) : -1
      const alt = id ? ultraAlt(x, z) : out >= 0 ? Math.min(1, out) : 0
      P.setXYZ(q, x, out >= 0 ? reliefHeight(out) : id ? BASE + Math.pow(alt, RELIEF_POW) * RELIEF : SEA_FLOOR, z)
      triOf(fine.x0, fine.z0, fine.size, fSeg, x, z) // ce que la pièce fine affiche ici
      A.aLand.array[q] = atTri(F.aLand.array) * (1 - w) + (id ? 1 : 0) * w
      A.aOut.array[q] = atTri(F.aOut.array) * (1 - w) + (out >= 0 ? 1 : 0) * w
      A.aAlt.array[q] = alt
      A.aFine.array.set([atTri(F.aFine.array, 4, 0), atTri(F.aFine.array, 4, 1), atTri(F.aFine.array, 4, 2), 0], q * 4)
      A.aUltra.array.set([atTri(FP, 3, 1), atTri(F.aAlt.array), w, 1], q * 4)
    }
    for (const a of Object.values(A)) a.needsUpdate = true
    g.computeBoundingSphere()
    const e = 0.0001
    cutU.value.set(ultra.x0 + e, ultra.z0 + e, ultra.x0 + ultra.size - e, ultra.z0 + ultra.size - e)
  }
  const hideUltra = () => { if (ultra.mesh) ultra.mesh.visible = false; ultra.lin = 0; ultraK.value = 0; cutU.value.set(9, 9, 9, 9) }
  const ultraGround = (x, z) => { // hauteur affichée sur la pièce de l'élément (sélection)
    const low = fineGround(x, z), id = idAt(x, z)
    if (!id) return low
    const hi = BASE + Math.pow(ultraAlt(x, z), RELIEF_POW) * RELIEF
    return low + (hi - low) * edgeIn(ultra, ULTRA_EDGE, x, z) * ultraK.value
  }
  const surfaceAt = (x, z) => (inPiece(ultra, x, z) ? ultraGround(x, z) : inPiece(fine, x, z) ? fineGround(x, z) : groundAt(x, z))
  // hauteur locale affichée, altitude réelle comprise (vue Près) : `alt` = l'altitude de ce point
  const shownAt = (x, z, low, alt) => {
    const k = trueScale && idAt(x, z) ? trueK.value : 0
    return k ? low + (trueHeightJs(alt, trueScale, mesh.scale.y) - low) * k : low
  }
  const altShownAt = (x, z) => (inPiece(ultra, x, z) ? ultraAlt(x, z) : inPiece(fine, x, z) ? fineAlt(x, z) : altAt(x, z))

  // Petits départements (Paris et sa couronne, Belfort, îles) : trop petits pour être visés.
  // Si le point touché est à moins de `radius` de l'un d'eux, c'est lui qu'on prend, le plus proche par son centre.
  const SMALL = 150 // cellules de la grille d'identifiants
  function snap(dep, x, z, radius) {
    if (!radius || !(data.deps[dep].cells >= SMALL)) return dep
    let best = dep, bestDist = Infinity
    for (let a = -4; a <= 4; a++) for (let b = -4; b <= 4; b++) {
      if (a * a + b * b > 16) continue
      const id = idAt(x + (a / 4) * radius, z + (b / 4) * radius)
      if (!id || data.deps[id - 1].cells >= SMALL) continue
      const c = data.deps[id - 1].c, dist = Math.hypot(c[0] - x, c[1] - z)
      if (dist < bestDist) { bestDist = dist; best = id - 1 }
    }
    return best
  }

  // Rayon d'un département autour d'un point (son centre) : la distance de sa maille la plus éloignée. Sert au cadrage.
  const radii = new Map()
  function radiusOf(dep, cx, cz) {
    const key = `${dep} ${cx} ${cz}`
    if (!radii.has(key)) {
      let r = 0
      for (let q = 0; q < ids.length; q++) {
        if (ids[q] !== dep + 1) continue
        const x = ((q % ID_N) + 0.5) / ID_N - 0.5, z = (Math.floor(q / ID_N) + 0.5) / ID_N - 0.5
        r = Math.max(r, Math.hypot(x - cx, z - cz))
      }
      radii.set(key, r + 0.5 / ID_N)
    }
    return radii.get(key)
  }

  return {
    mesh, hoverId, selectedId, radiusOf,
    isLand: (x, z) => idAt(x, z) !== 0,
    groundAt, // hauteur du maillage, avant l'échelle du relief
    // voitures : vert = valeur 0..1, bleu = 255 si le département a une donnée
    setCars(list) { list.forEach((v, i) => { values[(i + 1) * 4 + 1] = Math.round((v ?? 0) * 255); values[(i + 1) * 4 + 2] = v == null ? 0 : 255 }); valueTex.needsUpdate = true },
    setPlans(list) { list.forEach((v, i) => { values[(i + 1) * 4] = Math.round(v * 255) }); valueTex.needsUpdate = true },
    heightAt: (x, z) => mesh.position.y + shownAt(x, z, groundAt(x, z), altAt(x, z)) * mesh.scale.y,
    // Rayon → département : on descend le long du rayon dans le champ de hauteur, sans tester les 73 000 triangles.
    pick(ray, radius = 0) {
      const o = ray.origin, d = ray.direction
      if (d.y >= 0) return -1
      // le relief fin peut monter un peu plus haut que celui de base
      const t0 = (MAP_Y + BASE + RELIEF * 1.8 - o.y) / d.y, t1 = (MAP_Y - o.y) / d.y
      for (let s = 0; s <= 120; s++) {
        const t = t0 + ((t1 - t0) * s) / 120
        if (t < 0) continue
        const x = o.x + d.x * t, z = o.z + d.z * t
        if (Math.abs(x) > 0.5 || Math.abs(z) > 0.5) continue
        const dep = idAt(x, z)
        if (dep && dep !== FOREIGN && o.y + d.y * t <= mesh.position.y + shownAt(x, z, surfaceAt(x, z), altShownAt(x, z)) * mesh.scale.y) return snap(dep - 1, x, z, radius)
      }
      return -1
    },
    // Terrain fin : `grid` (octets, échelle en racine jusqu'à `cap` mètres), `altMax` = l'altitude 1 du maillage de base.
    // On en tire une fois pour toutes l'altitude affichée : forme d'ensemble du maillage de base + détail atténué.
    setFine({ grid, n, cap, altMax }) {
      const dec = Float32Array.from({ length: 256 }, (_, v) => ((v / 255) ** 2 * cap) / altMax)
      const f = new Float32Array(n * n), m = new Float32Array(n * n)
      for (let q = 0; q < f.length; q++) {
        m[q] = idAt(((q % n) + 0.5) / n - 0.5, (Math.floor(q / n) + 0.5) / n - 0.5) ? 1 : 0
        f[q] = dec[grid[q]] * m[q]
      }
      // moyenne locale sur la terre seule (flou en boîte, deux passes par axe) : la mer ne tire pas les côtes vers le bas
      const blur = (src) => {
        let a = src.slice(), b = new Float32Array(n * n)
        for (let pass = 0; pass < 2; pass++) for (const di of [1, 0]) {
          const stride = di ? 1 : n // somme glissante le long de chaque ligne (ou colonne) : un coût fixe par maille
          for (let line = 0; line < n; line++) {
            const o = di ? line * n : line, at = (r) => a[o + Math.min(n - 1, Math.max(0, r)) * stride]
            let s = 0
            for (let r = -FINE_BLUR; r <= FINE_BLUR; r++) s += at(r)
            for (let r = 0; r < n; r++) { b[o + r * stride] = s; s += at(r + FINE_BLUR + 1) - at(r - FINE_BLUR) }
          }
          ;[a, b] = [b, a]
        }
        return a
      }
      const bf = blur(f), bm = blur(m)
      const out = new Float32Array(n * n)
      for (let q = 0; q < out.length; q++) {
        if (!m[q]) continue
        const x = ((q % n) + 0.5) / n - 0.5, z = (Math.floor(q / n) + 0.5) / n - 0.5
        out[q] = Math.max(0, altAt(x, z) + (f[q] - bf[q] / bm[q]) * FINE_DETAIL)
      }
      fine.grid = out; fine.raw = f; fine.dec = dec; fine.n = n
    },
    hasFine: () => !!fine.grid,
    setDetail(on) {
      fine.dens = FINE_DENS[on ? 1 : 0]; ultra.dens = ULTRA_DENS[on ? 1 : 0]
      if (fine.mesh?.visible) placeFine(fine.x0 + fine.size / 2, fine.z0 + fine.size / 2)
    },
    // Chaque image : `want` = vue Dedans ; (cx, cz) = le point visé. Le relief fin monte et redescend en ~0,6 s.
    updateFine(dt, want, cx, cz, still) {
      if (!fine.grid) return
      // au bord du plateau, la pièce bute avant d'atteindre le point visé : on le compare à sa place possible, sinon elle se recalculerait à chaque image
      const stay = (v) => Math.min(0.5 - fine.size / 2, Math.max(fine.size / 2 - 0.5, v))
      cx = stay(cx); cz = stay(cz)
      if (want && (!fine.mesh?.visible || Math.max(Math.abs(cx - fine.x0 - fine.size / 2), Math.abs(cz - fine.z0 - fine.size / 2)) > FINE_MOVE)) {
        placeFine(cx, cz)
        fine.mesh.visible = true
      }
      fine.lin = still ? (want ? 1 : 0) : Math.min(1, Math.max(0, fine.lin + (want ? dt : -dt) / 0.6))
      fineK.value = fine.lin * fine.lin * (3 - 2 * fine.lin)
      if (!want && fine.lin === 0 && fine.mesh?.visible) { fine.mesh.visible = false; cut.value.set(9, 9, 9, 9); hideUltra() }
    },
    // Dalles de l'élément : `meta` (tiles, n, have) et `tile(k)` → octets de la dalle k (vide si elle manque), rien tant qu'elle charge.
    setTiles(meta, tile) { ultra.meta = meta; ultra.tile = tile },
    // dalles qu'il faut autour de (cx, cz) ; celles qui n'existent pas (mer, étranger) n'y sont pas
    tilesAround(cx, cz) {
      const { tiles, have } = ultra.meta, h = (ULTRA_CELLS / SEG) * 0.5 + 2 / (tiles * ultra.meta.n)
      const at = (v) => Math.min(tiles - 1, Math.max(0, Math.floor((v + 0.5) * tiles)))
      const list = []
      for (let j = at(cz - h); j <= at(cz + h); j++) for (let i = at(cx - h); i <= at(cx + h); i++) if (have.includes(j * tiles + i)) list.push(j * tiles + i)
      return list
    },
    // Chaque image : `want` = vue Dedans, un élément sélectionné, ses dalles chargées ; (cx, cz) = l'élément.
    // Changer d'élément : la pièce redescend d'abord, puis remonte au nouvel endroit.
    updateUltra(dt, want, cx, cz, still) {
      if (!fine.mesh?.visible || !fine.raw) { if (ultra.mesh?.visible) hideUltra(); return }
      const here = ultra.mesh?.visible && Math.hypot(cx - ultra.cx, cz - ultra.cz) < 1e-4
      const go = want && (here || ultra.lin === 0)
      if (go && !here) { placeUltra(cx, cz); ultra.mesh.visible = true }
      ultra.lin = still ? (go ? 1 : 0) : Math.min(1, Math.max(0, ultra.lin + (go ? dt / 0.9 : -dt / 0.35)))
      ultraK.value = ultra.lin * ultra.lin * (3 - 2 * ultra.lin)
      if (!go && ultra.lin === 0 && ultra.mesh?.visible) hideUltra()
    },
    update() {},
  }
}
