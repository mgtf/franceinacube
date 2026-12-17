import * as THREE from 'three/webgpu'
import { color, float, vec2, abs, dot, mix, pow, smoothstep, texture, time, uv, vec3, normalize, cameraPosition, positionWorld, pass, renderOutput, normalView, positionViewDirection } from 'three/tsl'
import { bloom } from 'three/addons/tsl/display/BloomNode.js'
import { fxaa } from 'three/addons/tsl/display/FXAANode.js'
import { MAP_Y, bitmapSoft } from './shared.js'

// Échelle de la simulation : le cube fait 2 m de côté, donc 1 unité = 2 m. La table arrive à 80 cm, les projecteurs sont à 4,80 m du sol.
// Éclairage de musée, comme une sculpture sous la nef d'Orsay : une verrière zénithale froide et douce, trois projecteurs chauds sur rail.
const BEAM_TOP = 1.85, R_TOP = 0.16, R_BOTTOM = 0.66
const RAIL_Y = 1.82
const SPOTS = [
  // position, couleur, intensité, rôle
  { at: [1.5, RAIL_Y, 1.15], tint: 0xffd6a0, power: 9 }, // principal, trois quarts face
  { at: [-1.65, RAIL_Y, 0.8], tint: 0xffe6c4, power: 3.4 }, // débouchage, plus faible
  { at: [0.25, RAIL_Y, -1.8], tint: 0xfff1dc, power: 3.2 }, // contre-jour, détache les reliefs
]

export function buildLights(scene) {
  // lumière renvoyée par la pierre de la salle
  scene.add(new THREE.HemisphereLight(0xd3dcea, 0x2b231b, 0.34))

  // la verrière : presque à la verticale, froide, seule à porter des ombres
  const sun = new THREE.DirectionalLight(0xeaf1ff, 0.95)
  sun.position.set(0.9, 3.4, 0.7)
  sun.castShadow = true
  sun.shadow.mapSize.set(2048, 2048) // assez fin pour l'ombre des navires sur l'eau
  Object.assign(sun.shadow.camera, { left: -0.72, right: 0.72, top: 0.72, bottom: -0.72, near: 0.5, far: 8 })
  sun.shadow.bias = -0.0006
  scene.add(sun)

  const base = { transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }
  const v = uv().y // 1 à la source, 0 à l'arrivée
  const soft = pow(abs(dot(normalView, positionViewDirection)), 1.6) // s'efface sur la silhouette
  // Vu dans l'axe, un cône montre son ouverture (un disque, et l'étoile des plans croisés) : il s'efface quand le regard s'aligne sur lui.
  const toEye = normalize(cameraPosition.sub(positionWorld))
  const offAxis = (axis) => float(1).sub(smoothstep(0.6, 0.9, abs(dot(toEye, vec3(axis.x, axis.y, axis.z)))))
  const volumes = new THREE.Group()

  // Chaque projecteur : une lumière et un cône de poussière éclairée à peine visible. Aucun raymarching.
  const target = new THREE.Vector3(0, MAP_Y, 0), up = new THREE.Vector3(0, 1, 0)
  SPOTS.forEach((s, k) => {
    const from = new THREE.Vector3(...s.at), len = from.distanceTo(target)
    const spot = new THREE.SpotLight(s.tint, s.power, 0, Math.atan(0.78 / len), 0.75, 2)
    spot.position.copy(from)
    spot.target.position.copy(target)
    scene.add(spot, spot.target)

    const mat = new THREE.MeshBasicNodeMaterial(base)
    const streak = texture(bitmapSoft, vec2(uv().x.mul(2).add(time.mul(0.008)).add(k * 0.37), 0.31 + k * 0.2)).r
    mat.colorNode = color(s.tint)
    mat.opacityNode = pow(v, 2.2).mul(smoothstep(0, 0.2, v)).mul(soft).mul(streak.mul(0.25).add(0.75)).mul(0.016 * s.power)
    const axis = from.clone().sub(target).normalize()
    mat.opacityNode = mat.opacityNode.mul(offAxis(axis))
    const cone = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.78, len, 28, 1, true), mat)
    cone.position.copy(from).add(target).multiplyScalar(0.5)
    cone.quaternion.setFromUnitVectors(up, axis)
    volumes.add(cone)
  })

  // La verrière : une colonne de jour très pâle, un cône ouvert + 3 plans croisés, striés par le bitmap.
  const H = BEAM_TOP - MAP_Y
  const beams = new THREE.Group()
  beams.position.y = MAP_Y + H / 2
  const day = color(0xdfe9ff)
  const skyward = offAxis(up).mul(float(1).sub(smoothstep(0.7, 1, v))) // s'éteint aussi vers le haut, sans bord net

  const coneMat = new THREE.MeshBasicNodeMaterial(base)
  const coneStreak = texture(bitmapSoft, vec2(uv().x.mul(3).add(time.mul(0.012)), 0.31)).r
  coneMat.colorNode = day
  coneMat.opacityNode = pow(v, 1.4).mul(smoothstep(0, 0.12, v)).mul(soft).mul(coneStreak.mul(0.7).add(0.3)).mul(0.1).mul(skyward)
  beams.add(new THREE.Mesh(new THREE.CylinderGeometry(R_TOP, R_BOTTOM, H, 40, 1, true), coneMat))

  const a = abs(uv().x.sub(0.5)).mul(2) // 0 sur l'axe, 1 au bord du plan
  const w = mix(float(1), float(R_TOP / R_BOTTOM), v) // demi-largeur du faisceau à cette hauteur
  const planeMat = new THREE.MeshBasicNodeMaterial(base)
  const planeStreak = texture(bitmapSoft, vec2(a.div(w).mul(1.4).add(time.mul(0.02)), 0.69)).g
  planeMat.colorNode = day
  planeMat.opacityNode = float(1).sub(smoothstep(w.mul(0.25), w, a)).mul(pow(v, 1.2)).mul(smoothstep(0, 0.1, v)).mul(planeStreak.mul(0.65).add(0.35)).mul(0.055).mul(skyward)
  const planeGeo = new THREE.PlaneGeometry(R_BOTTOM * 2, H)
  for (let i = 0; i < 3; i++) {
    const m = new THREE.Mesh(planeGeo, planeMat)
    m.rotation.y = (i / 3) * Math.PI + 0.3
    beams.add(m)
  }
  volumes.add(beams)
  volumes.traverse((o) => { o.renderOrder = 5 })
  scene.add(volumes)
  return { update: (dt) => { beams.rotation.y += dt * 0.03 } }
}

export function buildPipeline(renderer, scene, camera) {
  const pipeline = new THREE.RenderPipeline(renderer)
  const scenePass = pass(scene, camera, { samples: 4 })
  const out = scenePass.getTextureNode('output')
  // Anticrénelage : MSAA 4× sur la passe (arêtes des maillages) puis FXAA sur l'image finale (traits dessinés dans les shaders).
  pipeline.outputColorTransform = false
  pipeline.outputNode = fxaa(renderOutput(out.add(bloom(out, 0.4, 0.5, 0.9))))
  return pipeline
}
