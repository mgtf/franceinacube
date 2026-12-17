import * as THREE from 'three/webgpu'
import { float, sin, time, vec3, instanceIndex, positionLocal } from 'three/tsl'
import { MAP_Y } from '../shared.js'

// Registre des navires professionnels → une flotte par port. Une coque = SHIPS_PER_HULL navires enregistrés.
export const SHIPS_PER_HULL = 40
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

const CLEAR = 0.014 // distance minimale entre une coque et la terre : le rivage en pente déborde du trait de côte
const EDGE = 0.485 // bord du plateau

export function buildShips(ports, isLand) {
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
    const sp = 0.016
    const total = p.mat.reduce((n, m) => n + m[1], 0)
    // spirale autour du port, poussée vers le large : on ne garde que les places en pleine mer
    const cx = p.x + p.dir[0] * (CLEAR + sp), cz = p.z + p.dir[1] * (CLEAR + sp)
    let placed = 0
    for (let i = 0; i < 4000 && placed < k; i++) {
      const r = sp * Math.sqrt(i + 0.3), th = i * 2.39996
      const x = cx + Math.cos(th) * r, z = cz + Math.sin(th) * r
      if (!openSea(x, z)) continue
      // matériau de la coque : réparti selon les parts du port
      let acc = 0, name = p.mat[0][0]
      for (const [m, n] of p.mat) { acc += n / total; if ((placed + 0.5) / k <= acc) { name = m; break } }
      hulls.push({ port: pi, size, x, z, yaw: rnd() * Math.PI * 2, color: MATERIAL_COLORS[name] ?? OTHER_COLOR })
      placed++
    }
  })

  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.5, metalness: 0.1, flatShading: true, side: THREE.DoubleSide })
  // Houle à peine visible : la coque monte d'un rien puis revient à sa ligne de flottaison, sans jamais passer dessous.
  // Sur un maillage instancié, ce décalage s'applique après la matrice de l'instance : il est en unités de scène, pas en tailles de coque.
  const BOB = 0.0012, BOB_SPEED = 0.35
  mat.positionNode = positionLocal.add(vec3(0, sin(time.mul(BOB_SPEED).add(float(instanceIndex).mul(1.7))).mul(0.5).add(0.5).mul(BOB), 0))
  const mesh = new THREE.InstancedMesh(hullGeometry(), mat, hulls.length)
  const o = new THREE.Object3D(), c = new THREE.Color()
  hulls.forEach((h, i) => {
    o.position.set(h.x, MAP_Y + 0.004 + h.size * 0.18, h.z) // quille juste au-dessus de l'eau, pour que l'ombre se détache
    o.rotation.set(0, h.yaw, 0)
    o.scale.setScalar(h.size)
    o.updateMatrix()
    mesh.setMatrixAt(i, o.matrix)
    mesh.setColorAt(i, c.setHex(h.color))
  })
  mesh.castShadow = true
  mesh.userData = { kind: 'ships', portOf: hulls.map((h) => h.port) }
  mesh.computeBoundingSphere()
  return mesh
}
