import * as THREE from 'three/webgpu'
import { attribute, color, float, vec2, abs, mix, step, smoothstep, texture, uniform, positionWorld, max, min } from 'three/tsl'
import { MAP_Y, bitmap, bitmapSoft } from './shared.js'
import { plansGlow } from './layers/plans.js'
import { carsOn, CAR_COLORS } from './layers/cars.js'

const SEG = 191 // 192×192 sommets, ~73 000 triangles : budget mobile
const BASE = 0.006, SEA_FLOOR = -0.01
const RELIEF = 0.2, RELIEF_POW = 0.8 // relief volontairement amplifié : le fond de carte doit se lire d'un coup d'œil

const FOREIGN = 255 // terre voisine, hors de France : dessinée, mais sans donnée ni sélection

// Un fond de carte : un seul maillage de terrain. Altitude = relief réel amplifié, départements = texture d'identifiants.
// Sert pour la France entière comme pour les cartes locales d'outre-mer.
// altitude normalisée (1 = le plus haut point de la carte de France) → hauteur du maillage ; sert aussi au relief des pays voisins
export const reliefHeight = (a) => BASE + Math.pow(Math.max(0, a), RELIEF_POW) * RELIEF

// `outside(x, z)` : altitude normalisée de la terre voisine en ce point, ou -1. Là, le terrain ne plonge pas en falaise :
// il se prolonge à la hauteur du voisin et s'arrête net sur la frontière.
export function buildTerrain({ deps, ids, idN: ID_N, height, hN: H_N, outside = null }) {
  const data = { deps }

  const idAt = (x, z) => {
    const i = Math.floor((x + 0.5) * ID_N), j = Math.floor((z + 0.5) * ID_N)
    return i < 0 || j < 0 || i >= ID_N || j >= ID_N ? 0 : ids[j * ID_N + i]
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
  function reshape() {
    for (let k = 0; k < pos.count; k++) pos.setY(k, aOut[k] ? reliefHeight(outAlt[k]) : groundAt(pos.getX(k), pos.getZ(k)))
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
  const id = texture(idTex, uvMap).r.mul(255)
  const idE = texture(idTex, uvMap.add(vec2(px, 0))).r.mul(255), idS = texture(idTex, uvMap.add(vec2(0, px))).r.mul(255)
  const border = step(0.5, abs(id.sub(idE)).add(abs(id.sub(idS)))) // limite de département ou trait de côte
  const isHover = float(1).sub(step(0.5, abs(id.sub(hoverId)))), isSel = float(1).sub(step(0.5, abs(id.sub(selectedId))))
  // Contour de la sélection : là où « sélectionné ou non » change entre des points voisins, des deux côtés de la limite,
  // donc un trait fermé et continu, côte comprise. Un liseré sombre plus large le détache des terrains clairs.
  const selAt = (dx, dy) => float(1).sub(step(0.5, abs(texture(idTex, uvMap.add(vec2(dx, dy).mul(px))).r.mul(255).sub(selectedId))))
  const ring = (w) => {
    const a = selAt(w, 0), b = selAt(-w, 0), c = selAt(0, w), d = selAt(0, -w)
    return max(max(a, b), max(c, d)).sub(min(min(a, b), min(c, d))).mul(step(0.5, selectedId))
  }
  const selLine = ring(1.3), selHalo = ring(2.8)
  const value = texture(valueTex, vec2(id.add(0.5).div(256), 0.5))
  const plan = value.r

  // Habillage : une rampe d'altitude (prairie → blé → terre → roche → neige) et le bitmap, rien d'autre.
  const a = attribute('aAlt', 'float')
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
  // Voitures : la teinte du département recouvre la couleur d'altitude ; le relief reste lisible par l'éclairage.
  const tint = mix(color(CAR_COLORS[0]), color(CAR_COLORS[1]), value.g)
  const foreign = step(FOREIGN - 0.5, id)
  const surface = mix(mix(ramp, tint, value.b.mul(carsOn).mul(0.82)), color(0x6d6f68), foreign)
  const ground = surface.mul(patches.mul(0.2).add(0.88)).mul(pixel.mul(0.06).add(0.97)).mul(mix(1, 0.55, border)).mul(isHover.mul(0.25).add(isSel.mul(0.35)).add(1))
  mat.colorNode = mix(shore, ground, inland).mul(mix(1, 0.25, selHalo))
  mat.emissiveNode = plansGlow(plan).mul(0.75).mul(inland).mul(selHalo.oneMinus()).add(color(0xffffff).mul(selLine.mul(1.1)))

  if (outside) { // la France s'arrête sur la frontière : au-delà, c'est le fil de fer des voisins
    mat.opacityNode = float(1).sub(nearOut.mul(float(1).sub(step(0.5, land))))
    mat.alphaTest = 0.5
  }

  const mesh = new THREE.Mesh(geo, mat)
  mesh.position.y = MAP_Y
  mesh.castShadow = mesh.receiveShadow = true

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

  return {
    mesh, hoverId, selectedId,
    isLand: (x, z) => idAt(x, z) !== 0,
    groundAt, // hauteur du maillage, avant l'échelle du relief
    // voitures : vert = valeur 0..1, bleu = 255 si le département a une donnée
    setCars(list) { list.forEach((v, i) => { values[(i + 1) * 4 + 1] = Math.round((v ?? 0) * 255); values[(i + 1) * 4 + 2] = v == null ? 0 : 255 }); valueTex.needsUpdate = true },
    setPlans(list) { list.forEach((v, i) => { values[(i + 1) * 4] = Math.round(v * 255) }); valueTex.needsUpdate = true },
    heightAt: (x, z) => MAP_Y + groundAt(x, z) * mesh.scale.y,
    // Rayon → département : on descend le long du rayon dans le champ de hauteur, sans tester les 73 000 triangles.
    pick(ray, radius = 0) {
      const o = ray.origin, d = ray.direction
      if (d.y >= 0) return -1
      const t0 = (MAP_Y + BASE + RELIEF - o.y) / d.y, t1 = (MAP_Y - o.y) / d.y
      for (let s = 0; s <= 120; s++) {
        const t = t0 + ((t1 - t0) * s) / 120
        if (t < 0) continue
        const x = o.x + d.x * t, z = o.z + d.z * t
        if (Math.abs(x) > 0.5 || Math.abs(z) > 0.5) continue
        const dep = idAt(x, z)
        if (dep && dep !== FOREIGN && o.y + d.y * t <= MAP_Y + groundAt(x, z) * mesh.scale.y) return snap(dep - 1, x, z, radius)
      }
      return -1
    },
    update() {},
  }
}
