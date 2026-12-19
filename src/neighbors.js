import * as THREE from 'three/webgpu'
import { attribute, mix, positionLocal, vec3 } from 'three/tsl'
import { MAP_Y, trueK, trueHeight } from './shared.js'
import { reliefHeight } from './france.js'

// Pays voisins : leur relief en fil de fer, qui s'efface avec la distance à la France (environ 500 km) puis disparaît.
// Altitudes estimées (voir scripts/build-neighbors.mjs). Une grille de traits sur un fond sombre.
const REACH = 0.4 // 500 km à l'échelle de la scène
const ISLAND = 0.04 // autour des îles d'outre-mer, déplacées sur la carte, on ne dessine pas ce qui est réellement là

// altitude normalisée d'une terre voisine en un point (1 = sommet de la carte de France), ou -1
export function neighborAlt({ bin, n, half, altMax }, franceAltMax) {
  return (x, z) => {
    const i = Math.floor(((x + half) / (2 * half)) * n), j = Math.floor(((z + half) / (2 * half)) * n)
    const v = i < 0 || j < 0 || i >= n || j >= n ? 0 : bin[j * n + i]
    return v ? ((v / 255) * altMax) / franceAltMax : -1
  }
}

export function buildNeighbors(grid, franceAltMax, terrain, islands, trueScale = 0) {
  const { n, half } = grid, alt = neighborAlt(grid, franceAltMax), cell = (2 * half) / n
  const X = (i) => -half + (i + 0.5) * cell
  const nearIsland = (x, z) => islands.reduce((d, c) => Math.min(d, Math.hypot(c[0] - x, c[1] - z)), 1e9)
  // un sommet par case : 1 = terre voisine, 2 = France (pour raccorder le fil de fer au terrain), 0 = rien
  const kind = new Uint8Array(n * n), y = new Float32Array(n * n), dist = new Float32Array(n * n).fill(1e9), alts = new Float32Array(n * n)
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = X(i), z = X(j), k = j * n + i, a = alt(x, z)
    if (nearIsland(x, z) < ISLAND) continue
    // côté France, en altitude réelle, le point d'attache reste au plus bas : sous le terrain fin, jamais par-dessus ses vallées
    if (terrain.isLand(x, z)) { kind[k] = 2; y[k] = terrain.groundAt(x, z); alts[k] = 0; dist[k] = 0 }
    else if (a >= 0) { kind[k] = 1; y[k] = reliefHeight(a); alts[k] = a }
  }
  // distance à la France, par deux balayages de la grille
  const relax = (k, i, j, di, dj, w) => { const a = i + di, b = j + dj; if (a >= 0 && b >= 0 && a < n && b < n) dist[k] = Math.min(dist[k], dist[b * n + a] + w) }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const k = j * n + i; relax(k, i, j, -1, 0, cell); relax(k, i, j, 0, -1, cell); relax(k, i, j, -1, -1, cell * 1.414); relax(k, i, j, 1, -1, cell * 1.414) }
  for (let j = n - 1; j >= 0; j--) for (let i = n - 1; i >= 0; i--) { const k = j * n + i; relax(k, i, j, 1, 0, cell); relax(k, i, j, 0, 1, cell); relax(k, i, j, 1, 1, cell * 1.414); relax(k, i, j, -1, 1, cell * 1.414) }
  const fade = (k, x, z) => Math.max(0, 1 - dist[k] / REACH) ** 1.6 * Math.min(1, Math.max(0, (nearIsland(x, z) - ISLAND) / 0.03))

  // un sommet par case, partagé par les traits et par le fond
  const pos = new Float32Array(n * n * 3), fd = new Float32Array(n * n)
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const k = j * n + i; pos.set([X(i), y[k], X(j)], k * 3); fd[k] = kind[k] ? fade(k, X(i), X(j)) : 0 }
  const ok = (...ks) => ks.every((k) => kind[k]) && ks.some((k) => kind[k] === 1) && ks.some((k) => fd[k] > 0.01)
  const segs = [], tris = []
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const k = j * n + i, e = k + 1, s = k + n
    if (i + 1 < n && ok(k, e)) segs.push(k, e)
    if (j + 1 < n && ok(k, s)) segs.push(k, s)
    if (i + 1 < n && j + 1 < n && ok(k, e, s, s + 1)) tris.push(k, s, e, e, s, s + 1)
  }
  const geometry = (index) => {
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    g.setAttribute('fade', new THREE.BufferAttribute(fd, 1))
    g.setAttribute('aTrueAlt', new THREE.BufferAttribute(alts, 1))
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(index), 1))
    return g
  }
  const f = attribute('fade', 'float')
  // fond sombre sous les traits : sur le plateau, une terre voisine ne doit pas passer pour de la mer
  const fillMat = new THREE.MeshBasicNodeMaterial({ color: 0x0c1118, transparent: true, depthWrite: false })
  fillMat.opacityNode = f.sqrt().mul(0.94)
  // vue Près : comme le terrain, le relief voisin descend à sa vraie hauteur
  const shown = vec3(positionLocal.x, mix(positionLocal.y, trueHeight(attribute('aTrueAlt', 'float'), trueScale), trueK), positionLocal.z)
  if (trueScale) fillMat.positionNode = shown
  const fill = new THREE.Mesh(geometry(tris), fillMat)
  const lineMat = new THREE.LineBasicNodeMaterial({ color: 0x9db6cf, transparent: true, depthWrite: false })
  lineMat.opacityNode = f.mul(0.6)
  if (trueScale) lineMat.positionNode = shown
  const lines = new THREE.LineSegments(geometry(segs), lineMat)
  fill.renderOrder = 1
  lines.renderOrder = 2
  fill.frustumCulled = lines.frustumCulled = false
  const group = new THREE.Group()
  group.add(fill, lines)
  group.position.y = MAP_Y
  group.userData.segments = segs.length / 2
  return group
}

