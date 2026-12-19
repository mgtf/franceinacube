import * as THREE from 'three/webgpu'
import { color, float, vec2, vec3, mix, pow, abs, max, dot, sin, normalize, smoothstep, texture, time, uniform, normalView, positionViewDirection, positionWorld } from 'three/tsl'
import { BLOCK_H, MAP_Y, SEA_LEVEL, bitmap } from './shared.js'

// depth : { data: Uint8Array, n } grille de profondeur (0 = rivage, 255 = le plus profond), ou null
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
  const seaMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.28, metalness: 0.25 })
  // Couleur selon la profondeur réelle (Shom) : lagon turquoise sur le plateau, bleu nuit au-delà du talus.
  let water = mix(color(0x052233), color(0x0d5672), wave.mul(0.7))
  if (depth) {
    const grid = (data, n) => {
      const t = new THREE.DataTexture(data.slice(), n, n, THREE.RedFormat)
      t.magFilter = t.minFilter = THREE.LinearFilter
      t.needsUpdate = true
      return t
    }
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
  seaMat.colorNode = water.mul(seaGrain.mul(0.14).add(0.93))
  seaMat.emissiveNode = color(0x9fd8ff).mul(graze.mul(0.35))
  const sea = new THREE.Mesh(new THREE.PlaneGeometry(0.998, 0.998).rotateX(-Math.PI / 2), seaMat)
  sea.position.y = MAP_Y + SEA_LEVEL
  sea.receiveShadow = true
  g.add(sea)

  // Socle et sol de pierre de la salle : il reçoit les flaques des projecteurs, s'assombrit au pied de la table et se perd dans le noir.
  const plinth = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.07, 1.3), new THREE.MeshStandardNodeMaterial({ color: 0x14181f, roughness: 0.55, metalness: 0.4 }))
  plinth.position.y = -0.5 - 0.045
  plinth.receiveShadow = true
  g.add(plinth)
  const floorMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.82, metalness: 0 })
  const fp = positionWorld.xz
  const slab = texture(bitmap, fp.mul(1.6)).r.mul(0.05).add(0.96) // dalles à peine marquées
  const foot = smoothstep(0.6, 1.05, max(abs(fp.x), abs(fp.y))).mul(0.75).add(0.25) // ombre de contact au pied de la table
  const far = float(1).sub(smoothstep(1.4, 4.6, fp.length()))
  floorMat.colorNode = color(0x5c554d).mul(slab).mul(foot).mul(far)
  const floor = new THREE.Mesh(new THREE.CircleGeometry(6, 48).rotateX(-Math.PI / 2), floorMat)
  floor.position.y = -0.5 - 0.08
  g.add(floor)

  return g
}
