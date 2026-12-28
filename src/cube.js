import * as THREE from 'three/webgpu'
import { cameraPosition, color, float, floor as floorOf, fract, vec2, vec3, mix, pow, abs, max, dot, sin, normalize, smoothstep, texture, time, uniform, normalView, positionViewDirection, positionWorld, transformNormalToView } from 'three/tsl'
import { BLOCK_H, MAP_Y, SEA_LEVEL, bitmap, bitmapSoft, seaMirror } from './shared.js'

// depth : { data: Uint8Array, n } grille de profondeur (0 = rivage, 255 = le plus profond), ou null
export const SHORE_REACH = 0.03 // portée de la grille des distances à la côte, en unités de scène
const WAVE_PERIOD = 6 // secondes entre deux vagues : une mer calme

// Dentelle d'écume : le bord de cellules de Voronoï, une petite image répétable calculée au démarrage (128×128, un octet par point).
function laceTexture() {
  const N = 128, CELLS = 7, pts = [], data = new Uint8Array(N * N)
  let seed = 41
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
  for (let j = 0; j < CELLS; j++) for (let i = 0; i < CELLS; i++) pts.push([(i + rnd()) / CELLS, (j + rnd()) / CELLS])
  for (let q = 0; q < N * N; q++) {
    const x = (q % N) / N, y = Math.floor(q / N) / N
    let a = 9, b = 9 // les deux points les plus proches, l'image se répétant dans les deux sens
    for (const [u, v] of pts) {
      let dx = Math.abs(u - x), dy = Math.abs(v - y)
      dx = Math.min(dx, 1 - dx); dy = Math.min(dy, 1 - dy)
      const d = Math.hypot(dx, dy)
      if (d < a) { b = a; a = d } else if (d < b) b = d
    }
    data[q] = 255 * Math.max(0, 1 - (b - a) * CELLS * 1.7)
  }
  const t = new THREE.DataTexture(data, N, N, THREE.RedFormat)
  t.wrapS = t.wrapT = THREE.RepeatWrapping
  t.magFilter = THREE.LinearFilter
  t.minFilter = THREE.LinearMipmapLinearFilter
  t.generateMipmaps = true
  t.anisotropy = 4
  t.needsUpdate = true
  return t
}

export const seaDetail = uniform(0) // 1 en hi poly : le relief des fonds se lit sous l'eau

export function buildCube(depth = null) {
  const g = new THREE.Group()

  // Bloc plein : strates en pixels tirées du bitmap, comme une carotte géologique.
  const strata = texture(bitmap, vec2(positionWorld.x.add(positionWorld.z).mul(0.55), positionWorld.y.mul(5.5))).r
  const grain = texture(bitmap, vec2(positionWorld.x.add(positionWorld.z).mul(23), positionWorld.y.mul(23))).g
  const blockMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0 })
  blockMat.colorNode = mix(color(0x1d1713), color(0x5d4a3a), strata).mul(grain.mul(0.18).add(0.9))
  const block = new THREE.Mesh(new THREE.BoxGeometry(0.998, BLOCK_H, 0.998), blockMat)
  block.position.y = -0.5 + BLOCK_H / 2 - 0.001
  block.receiveShadow = true
  g.add(block)

  // Coffrage : des planches épaisses autour du bloc, dont le chant dépasse juste de l'eau. Un seul maillage, 16 faces.
  const WALL = 0.03, RIM = 0.008
  const half = 0.499, out = half + WALL
  const frameShape = new THREE.Shape([new THREE.Vector2(-out, -out), new THREE.Vector2(out, -out), new THREE.Vector2(out, out), new THREE.Vector2(-out, out)])
  frameShape.holes.push(new THREE.Path([new THREE.Vector2(-half, -half), new THREE.Vector2(-half, half), new THREE.Vector2(half, half), new THREE.Vector2(half, -half)]))
  const frameH = MAP_Y + RIM + 0.5
  const plank = texture(bitmap, vec2(positionWorld.x.sub(positionWorld.z).mul(3.1), positionWorld.y.mul(9))).r
  const frameMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0 })
  frameMat.colorNode = mix(color(0x2a1f17), color(0x6b5440), plank).mul(grain.mul(0.2).add(0.9))
  const frame = new THREE.Mesh(new THREE.ExtrudeGeometry(frameShape, { depth: frameH, bevelEnabled: false }).rotateX(-Math.PI / 2), frameMat)
  frame.position.y = -0.5
  frame.receiveShadow = true
  g.add(frame)

  // Mer : ondulation procédurale, reflet rasant, grain discret.
  const p = positionWorld.xz
  // une seule houle, très légère : deux ondes croisées dessinaient des disques qui glissaient sur l'eau
  const wave = sin(p.x.mul(38).add(p.y.mul(17)).add(time.mul(0.5))).mul(0.5).add(0.5)
  const seaGrain = texture(bitmap, p.mul(19)).b
  const graze = pow(float(1).sub(abs(dot(normalView, positionViewDirection))), 4)
  const seaMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.16, metalness: 0 })
  // Rides figées, à peine creusées : elles cassent le reflet de la verrière comme un verre coulé, sans motif qui se déplace.
  const ride = (x, z, a) => texture(bitmapSoft, vec2(p.x.mul(x).sub(p.y.mul(z)), p.x.mul(z).add(p.y.mul(x)))).rg.sub(0.52).mul(a)
  const tilt = ride(1.9, 0.7, 0.03).add(ride(4.1, -3.3, 0.022)).add(ride(6.7, 9.1, 0.014))
  seaMat.normalNode = transformNormalToView(normalize(vec3(tilt.x, 1, tilt.y)))
  // Couleur selon la profondeur réelle (Shom) : lagon turquoise sur le plateau, bleu nuit au-delà du talus.
  const grid = (data, n, format = THREE.RedFormat) => {
    const t = new THREE.DataTexture(data.slice(), n, n, format)
    t.magFilter = t.minFilter = THREE.LinearFilter
    t.needsUpdate = true
    return t
  }
  // Écume : tout est réglé sur la distance à la côte. La largeur suit la caméra : lisible en vue Carte, fine en vue Près.
  const laceTex = laceTexture()
  const shoreMap = texture(grid(new Uint8Array(8).fill(255), 2, THREE.RGFormat), p.add(0.5)) // (distance à la côte, ouverture sur le large)
  g.userData.setShore = (data) => { const old = shoreMap.value; shoreMap.value = grid(data, Math.round(Math.sqrt(data.length / 2)), THREE.RGFormat); old.dispose() }
  // `s` : distance à la côte, en largeurs de vague ; `late` : les vagues n'arrivent pas partout en même temps.
  const reach = cameraPosition.sub(positionWorld).length().mul(0.0045).clamp(0.0024, 0.006)
  const s = shoreMap.r.mul(SHORE_REACH).div(reach).add(texture(bitmapSoft, p.mul(21)).r.sub(0.5).mul(0.9))
  const late = texture(bitmapSoft, p.mul(2.3)).g.mul(2).add(texture(bitmapSoft, vec2(p.y, p.x).mul(7)).b.mul(0.7))
  const beat = time.div(WAVE_PERIOD).add(late)
  // Dentelle : le bord des bulles. Deux couches qui glissent à peine l'une sur l'autre, donc elle se défait et se reforme ; plus fine de près.
  const bubbles = (k, dir) => texture(laceTex, p.mul(k).add(time.mul(0.004 * dir))).r
  const lace = mix(bubbles(150, 1).add(bubbles(97, -1)), bubbles(62, 1).add(bubbles(41, -1)), smoothstep(0.0028, 0.005, reach)).mul(0.5)
  // Vagues : des fronts qui viennent du large vers la terre. Devant, un bord net ; derrière, l'écume se troue et disparaît.
  const phase = s.div(1.35).add(beat), behind = fract(phase)
  // chaque vague a ses tronçons forts et ses trous ; les caps ouverts sur le large sont battus, les baies restent calmes
  const open = smoothstep(0.38, 0.62, shoreMap.g).mul(0.92).add(0.08)
  const force = smoothstep(0.28, 0.72, texture(bitmapSoft, p.mul(5.3).add(floorOf(phase).mul(0.37))).r).mul(0.85).add(0.15).mul(open)
  const close = smoothstep(0.8, 4, s).oneMinus() // elles se lèvent en approchant
  const body = smoothstep(0, 0.09, behind).mul(behind.oneMinus().pow(3)).mul(force).mul(close)
  const roll = smoothstep(0.08, 0.6, body.mul(1.5).add(lace.mul(0.75)).sub(0.62)).mul(smoothstep(0.03, 0.2, body))
  // Ressac : la vague arrivée monte au bord, puis se retire en laissant une dentelle qui s'efface.
  const since = fract(beat), up = smoothstep(0, 0.12, since).mul(since.oneMinus().pow(1.8)).mul(open)
  const wash = smoothstep(up.mul(0.7), up.mul(0.7).add(0.4), s).oneMinus().mul(smoothstep(0.15, 0.75, lace.mul(0.8).add(up.mul(0.8)).sub(0.1)))
  const foam = max(roll.mul(0.8), wash.mul(0.7))
  const crest = body.mul(0.35) // l'eau s'éclaircit dans l'épaisseur de la vague
  let water = mix(color(0x052233), color(0x0d5672), wave.mul(0.7))
  if (depth) {
    const texel = uniform(1 / depth.n)
    const depthMap = texture(grid(depth.data, depth.n), p.add(0.5))
    // autre carte ou autre niveau de détail : autres fonds, éventuellement une grille d'une autre taille
    g.userData.setDepth = (data, n = Math.round(Math.sqrt(data.length))) => {
      const old = depthMap.value
      if (old.image.width === n) { old.image.data.set(data); old.needsUpdate = true; return }
      depthMap.value = grid(data, n)
      texel.value = 1 / n
      old.dispose()
    }
    const d = depthMap.r // 0 rivage → 1 abysses
    let ramp = mix(color(0x3fb8b0), color(0x1a7f9a), smoothstep(0.0, 0.18, d))
    ramp = mix(ramp, color(0x0d4a6e), smoothstep(0.18, 0.45, d))
    ramp = mix(ramp, color(0x061b38), smoothstep(0.45, 0.85, d))
    water = ramp.mul(wave.mul(0.05).add(0.95))
    // Hi poly : le relief du fond se lit sous l'eau, ombré par une lumière rasante venue du nord-ouest (talus, canyons, bancs).
    const at = (dx, dz) => depthMap.sample(p.add(0.5).add(vec2(dx, dz).mul(texel))).r // sample() suit la grille quand on la remplace
    const slope = vec2(at(1, 0).sub(at(-1, 0)), at(0, 1).sub(at(0, -1))).mul(seaDetail.mul(9))
    const shade = dot(normalize(vec3(slope.x.negate(), 1, slope.y.negate())), normalize(vec3(-0.55, 0.6, -0.55))).div(0.6).clamp(0.55, 1.35)
    water = water.mul(mix(float(1), shade, seaDetail.mul(0.6)))
  }
  seaMat.colorNode = mix(mix(water.mul(seaGrain.mul(0.14).add(0.93)), color(0x7fd6d0), crest), color(0xe9f5f4), foam)
  // reflet du relief et des coques (hi poly) : faible vu d'en haut, franc en vue rasante
  const fresnel = pow(float(1).sub(abs(dot(normalView, positionViewDirection))), 3).mul(0.75).add(0.16)
  seaMat.emissiveNode = color(0x9fd8ff).mul(graze.mul(0.12)).add(seaMirror.rgb.mul(fresnel))
  const sea = new THREE.Mesh(new THREE.PlaneGeometry(0.998, 0.998).rotateX(-Math.PI / 2), seaMat)
  sea.position.y = MAP_Y + SEA_LEVEL
  sea.receiveShadow = true
  g.add(sea)

  // Socle et sol de pierre de la salle : il reçoit les flaques des projecteurs, s'assombrit au pied de la table et se perd dans le noir.
  const plinth = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.07, 1.3), new THREE.MeshStandardNodeMaterial({ color: 0x14181f, roughness: 0.32, metalness: 0.4 }))
  plinth.position.y = -0.5 - 0.045
  plinth.receiveShadow = true
  g.add(plinth)
  const floorMat = new THREE.MeshLambertNodeMaterial() // mat : il ne reflète pas la salle, il se perd dans le noir
  const fp = positionWorld.xz
  const slab = texture(bitmap, fp.mul(1.6)).r.mul(0.05).add(0.96) // dalles à peine marquées
  const foot = smoothstep(0.6, 1.05, max(abs(fp.x), abs(fp.y))).mul(0.75).add(0.25) // ombre de contact au pied de la table
  const far = float(1).sub(smoothstep(1.4, 4.6, fp.length()))
  floorMat.colorNode = color(0x857b70).mul(slab).mul(foot).mul(far)
  const floor = new THREE.Mesh(new THREE.CircleGeometry(6, 48).rotateX(-Math.PI / 2), floorMat)
  floor.position.y = -0.5 - 0.08
  g.add(floor)

  return g
}
