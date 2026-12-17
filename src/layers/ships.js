import * as THREE from 'three/webgpu'
import { float, sin, time, vec3, instanceIndex, positionLocal } from 'three/tsl'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { MAP_Y } from '../shared.js'

// Registre des navires professionnels → une flotte par port. Une coque = SHIPS_PER_HULL navires enregistrés.
export const SHIPS_PER_HULL = 80
const MATERIAL_COLORS = { PLASTIQUE: 0xeef2f5, 'POLYESTER EPOXY': 0x6fd0de, BOIS: 0xb87a3d, METAL: 0x8794a2, ACIER: 0x55637a, 'AG/4 - ALU': 0xc4ced6 }
const OTHER_COLOR = 0xe0a63c

// Coque : 7 faces (4 pour la coque, 3 pour la cabine), longueur 1 le long de x.
function hullGeometry() {
  const B = [0.5, 0.1, 0], L = [-0.5, 0.1, 0.2], R = [-0.5, 0.1, -0.2], K = [-0.2, -0.16, 0]
  const a = [-0.4, 0.1, 0.1], b = [-0.4, 0.1, -0.1], c = [-0.05, 0.1, 0], t = [-0.3, 0.3, 0]
  const tris = [B, R, L, B, L, K, B, K, R, L, R, K, a, c, t, c, b, t, b, a, t]
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(tris.flat()), 3))
  g.computeVertexNormals()
  return g
}

// Coque détaillée (mode hi poly) : mêmes dimensions, carène arrondie en couples, pont, tableau arrière, timonerie, toit et mât.
function hullGeometryHi() {
  const NS = 14, NJ = 10, pos = [], idx = []
  const section = (t) => {
    const w = 0.2 * Math.pow(1 - t * t * t, 0.7) * (0.82 + 0.18 * Math.min(1, t / 0.25)) // demi-largeur : pincée à l'étrave, un peu rentrée à la poupe
    return { x: -0.5 + t, w, deck: 0.1 + 0.07 * t * t, depth: 0.26 * (1 - 0.55 * t ** 4) } // tonture : l'étrave se relève, la quille remonte
  }
  for (let i = 0; i <= NS; i++) {
    const s = section(i / NS)
    for (let j = 0; j <= NJ; j++) {
      const a = (j / NJ) * Math.PI, c = Math.cos(a)
      pos.push(s.x, s.deck - s.depth * Math.pow(Math.sin(a), 0.9), s.w * Math.sign(c) * Math.pow(Math.abs(c), 0.7))
    }
  }
  const at = (i, j) => i * (NJ + 1) + j
  for (let i = 0; i < NS; i++) for (let j = 0; j < NJ; j++) idx.push(at(i, j), at(i + 1, j), at(i, j + 1), at(i, j + 1), at(i + 1, j), at(i + 1, j + 1))
  const skin = new THREE.BufferGeometry()
  skin.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3))
  skin.setIndex(idx)
  skin.computeVertexNormals()
  // pont et tableau arrière : sommets à part, pour garder une arête franche avec la carène
  const flat = []
  const v = (i, j) => pos.slice(at(i, j) * 3, at(i, j) * 3 + 3)
  for (let i = 0; i < NS; i++) flat.push(v(i, 0), v(i, NJ), v(i + 1, 0), v(i + 1, 0), v(i, NJ), v(i + 1, NJ))
  const s0 = section(0), mid = [s0.x, s0.deck - s0.depth * 0.4, 0]
  for (let j = 0; j < NJ; j++) flat.push(mid, v(0, j), v(0, j + 1))
  const caps = new THREE.BufferGeometry()
  caps.setAttribute('position', new THREE.BufferAttribute(new Float32Array(flat.flat()), 3))
  caps.computeVertexNormals()
  const part = (g, x, y, z) => { g.translate(x, y, z); const n = g.toNonIndexed(); n.deleteAttribute('uv'); return n }
  return mergeGeometries([
    skin.toNonIndexed(), caps,
    part(new THREE.BoxGeometry(0.26, 0.13, 0.19), -0.2, 0.165, 0), // timonerie
    part(new THREE.BoxGeometry(0.31, 0.018, 0.24), -0.19, 0.239, 0), // toit débordant
    part(new THREE.CylinderGeometry(0.008, 0.012, 0.3, 8), -0.12, 0.39, 0), // mât
    part(new THREE.BoxGeometry(0.012, 0.012, 0.16), -0.12, 0.47, 0), // vergue
  ])
}

const CLEAR = 0.014 // distance minimale entre une coque et la terre : le rivage en pente déborde du trait de côte
const EDGE = 0.485 // bord du plateau

export function buildShips(ports, isLand, poofs = null) {
  const hulls = []
  let seed = 7
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
  // en pleine mer : ni le point ni son voisinage ne touchent la terre
  const openSea = (x, z) => {
    if (Math.abs(x) > EDGE || Math.abs(z) > EDGE) return false
    if (isLand(x, z)) return false
    for (let a = 0; a < 8; a++) if (isLand(x + Math.cos(a * 0.785) * CLEAR, z + Math.sin(a * 0.785) * CLEAR)) return false
    return true
  }
  ports.forEach((p, pi) => {
    const k = Math.max(1, Math.round(p.n / SHIPS_PER_HULL))
    const size = 0.017 + Math.min(1, Math.max(0, ((p.len ?? 8) - 5) / 20)) * 0.016
    const sp = size * 0.85 // pas de la spirale : une longueur de coque et demie entre voisines
    const total = p.mat.reduce((n, m) => n + m[1], 0)
    // spirale autour du port, poussée vers le large : on ne garde que les places en pleine mer
    const cx = p.x + p.dir[0] * (CLEAR + sp), cz = p.z + p.dir[1] * (CLEAR + sp)
    let placed = 0
    for (let i = 0; i < 4000 && placed < k; i++) {
      const r = sp * Math.sqrt(i + 0.3), th = i * 2.39996
      const x = cx + Math.cos(th) * r, z = cz + Math.sin(th) * r
      if (!openSea(x, z)) continue
      if (hulls.some((h) => Math.hypot(h.x - x, h.z - z) < (h.size + size) * 0.6)) continue // ni chevauchement, ni mêlée avec la flotte du port voisin
      // matériau de la coque : réparti selon les parts du port
      let acc = 0, name = p.mat[0][0]
      for (const [m, n] of p.mat) { acc += n / total; if ((placed + 0.5) / k <= acc) { name = m; break } }
      hulls.push({ port: pi, size, x, z, wait: rnd() * 0.08, yaw: rnd() * Math.PI * 2, color: MATERIAL_COLORS[name] ?? OTHER_COLOR })
      placed++
    }
  })

  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.5, metalness: 0.1, flatShading: true, side: THREE.DoubleSide })
  // Houle à peine visible : la coque monte d'un rien puis revient à sa ligne de flottaison, sans jamais passer dessous.
  // Sur un maillage instancié, ce décalage s'applique après la matrice de l'instance : il est en unités de scène, pas en tailles de coque.
  const BOB = 0.0012, BOB_SPEED = 0.35
  mat.positionNode = positionLocal.add(vec3(0, sin(time.mul(BOB_SPEED).add(float(instanceIndex).mul(1.7))).mul(0.5).add(0.5).mul(BOB), 0))
  const matHi = new THREE.MeshStandardNodeMaterial({ roughness: 0.45, metalness: 0.1, side: THREE.DoubleSide })
  matHi.positionNode = mat.positionNode
  const lo = hullGeometry()
  let hi = null // construite à la première demande
  const mesh = new THREE.InstancedMesh(lo, mat, hulls.length)
  const o = new THREE.Object3D(), c = new THREE.Color()
  const place = (h, i, k = 1) => {
    o.position.set(h.x, MAP_Y + 0.004 + h.size * 0.18, h.z) // quille juste au-dessus de l'eau, pour que l'ombre se détache
    o.rotation.set(0, h.yaw, 0)
    o.scale.setScalar(Math.max(1e-5, h.size * k))
    o.updateMatrix()
    mesh.setMatrixAt(i, o.matrix)
  }
  hulls.forEach((h, i) => { place(h, i); mesh.setColorAt(i, c.setHex(h.color)) })
  // Éteindre la couche : chaque coque disparaît à son tour dans un pouf. La rallumer : elles reviennent une à une.
  const ease = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t) }
  let shown = true, since = -1e9, moving = false
  mesh.castShadow = true
  mesh.userData = {
    kind: 'ships', portOf: hulls.map((h) => h.port),
    show(on, animate) {
      if (on === shown) return
      shown = on
      if (!animate || !poofs) { hulls.forEach((h, i) => place(h, i, 1)); mesh.instanceMatrix.needsUpdate = true; mesh.visible = on; moving = false; return }
      since = poofs.now
      moving = true
      mesh.visible = true
      if (!on) for (const h of hulls) poofs.burst(h.x, MAP_Y + 0.004 + h.size * 0.3, h.z, h.size * 2.1, h.wait * 0.3)
    },
    update() {
      if (!moving) return
      const t = poofs.now - since
      // la coque s'efface juste après l'éclosion de son pouf, quand il la cache déjà
      // partir va bien plus vite que revenir
      hulls.forEach((h, i) => place(h, i, shown ? ease((t - h.wait) / 0.12) : 1 - ease((t - h.wait * 0.3 - 0.01) / 0.03)))
      mesh.instanceMatrix.needsUpdate = true
      if (t > (shown ? 0.3 : 0.12)) { moving = false; mesh.visible = shown }
    },
    setDetail(on) { // low poly : 7 faces à facettes ; hi poly : coque lissée
      mesh.geometry = on ? (hi ??= hullGeometryHi()) : lo
      mesh.material = on ? matHi : mat
    },
  }
  mesh.computeBoundingSphere()
  return mesh
}
