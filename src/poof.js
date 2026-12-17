import * as THREE from 'three/webgpu'
import { float, cos, sin, smoothstep, step, texture, uniform, uv, varying, vec2, vec3, vec4, attribute, positionGeometry, cameraProjectionMatrix, modelViewMatrix } from 'three/tsl'
import { puffAtlas } from './layers/sky.js'

// « Pouf » : le petit nuage dans lequel un élément disparaît, et qui s'efface à son tour.
// Un seul maillage instancié de flocons tournés vers la caméra (les mêmes motifs que les nuages), rempli en anneau.
const LIFE = 0.9 // secondes
const PUFFS = 3 // flocons par pouf

export function buildPoofs(capacity = 600) {
  const quad = new THREE.PlaneGeometry(1, 1).deleteAttribute('normal')
  const center = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3)
  const life = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4).fill(-1e9), 4) // départ, taille, motif, angle
  center.setUsage(THREE.DynamicDrawUsage)
  life.setUsage(THREE.DynamicDrawUsage)
  quad.setAttribute('center', center)
  quad.setAttribute('life', life)
  const now = uniform(0)
  const l = attribute('life', 'vec4')
  const age = now.sub(l.x).div(LIFE)
  const alive = step(0, age).mul(step(age, 1))
  const soon = float(1).sub(age.clamp(0, 1)).pow(3).oneMinus() // départ vif, fin très douce
  const grow = soon.mul(0.7).add(0.5) // gonfle vite autour de l'objet, puis s'étale lentement en se dissipant
  const ang = l.w.add(soon.mul(0.5))
  const corner = positionGeometry.xy.mul(l.y).mul(grow).mul(alive)
  const turned = vec2(corner.x.mul(cos(ang)).sub(corner.y.mul(sin(ang))), corner.x.mul(sin(ang)).add(corner.y.mul(cos(ang))))
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false })
  mat.vertexNode = cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(attribute('center', 'vec3').add(vec3(0, soon.mul(l.y).mul(0.3), 0)), 1)).add(vec4(turned, 0, 0)))
  const tile = vec2(l.z.mod(2), l.z.div(2).floor())
  // apparaît en un dixième de la vie (pas de flash), puis s'efface longuement
  const fade = varying(smoothstep(0, 0.1, age).mul(float(1).sub(smoothstep(0.1, 1, age)).pow(1.5)).mul(alive))
  mat.opacityNode = texture(puffAtlas(), uv().add(tile).mul(0.5)).r.mul(fade).mul(0.13)
  mat.colorNode = vec3(1, 0.98, 0.95)
  const mesh = new THREE.InstancedMesh(quad, mat, capacity)
  mesh.frustumCulled = false
  mesh.renderOrder = 6
  let next = 0, clock = 0, busyUntil = -1
  mesh.visible = false
  return {
    mesh,
    get now() { return clock },
    // un pouf à cet endroit, dans `delay` secondes
    burst(x, y, z, size, delay = 0) {
      for (let k = 0; k < PUFFS; k++) {
        const i = next
        next = (next + 1) % capacity
        const a = Math.random() * 6.283, r = k ? size * 0.22 : 0
        center.setXYZ(i, x + Math.cos(a) * r, y + (k ? Math.random() * size * 0.2 : 0), z + Math.sin(a) * r)
        life.setXYZW(i, clock + delay + k * 0.006, size * (k ? 0.75 : 1), (i + k) % 4, a)
      }
      center.needsUpdate = life.needsUpdate = true
      busyUntil = Math.max(busyUntil, clock + delay + LIFE + 0.2)
      mesh.visible = true
    },
    update(dt) {
      clock += dt
      now.value = clock
      if (mesh.visible && clock > busyUntil) mesh.visible = false // rien à dessiner entre deux poufs
    },
  }
}
