import * as THREE from 'three/webgpu'
import { Fn, If, Loop, Break, getScreenPosition, getViewPosition, hash, instanceIndex, sin, color, float, vec2, vec4, abs, builtinAOContext, dot, fract, mix, pow, rtt, screenCoordinate, screenUV, smoothstep, texture, time, uniform, uv, vec3, normalize, cameraPosition, positionWorld, pass, renderOutput, normalView, positionViewDirection } from 'three/tsl'
import { bloom } from 'three/addons/tsl/display/BloomNode.js'
import { fxaa } from 'three/addons/tsl/display/FXAANode.js'
import { ao } from 'three/addons/tsl/display/GTAONode.js'
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js'
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js'
import { MAP_Y, SEA_LEVEL, bitmapSoft, seaMirror } from './shared.js'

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

// La salle telle que la maquette la reflète : murs sombres, verrière, trois projecteurs, sol de pierre. Rendue une seule fois, au
// démarrage, dans une petite image préfiltrée par rugosité : l'eau, les coques et le socle y prennent leurs reflets, le relief sa lumière d'ambiance.
function roomLight(renderer) {
  const room = new THREE.Scene(), gen = new THREE.PMREMGenerator(renderer)
  const panel = (w, h, at, tint, power) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(tint).multiplyScalar(power), side: THREE.DoubleSide }))
    m.position.set(...at)
    m.lookAt(0, 0, 0)
    room.add(m)
  }
  room.add(new THREE.Mesh(new THREE.BoxGeometry(12, 6, 12).translate(0, 1.5, 0), new THREE.MeshBasicMaterial({ color: 0x1b2029, side: THREE.BackSide })))
  for (let i = -1; i <= 1; i++) panel(1.5, 5, [i * 1.9, 4, -0.6], 0xdfe9ff, 5) // les trois travées de la verrière
  for (const s of SPOTS) panel(0.5, 0.5, s.at.map((v) => v * 1.6), s.tint, s.power * 3)
  panel(9, 9, [0, -1.4, 0.001], 0x3a2f25, 1)
  const env = gen.fromScene(room, 0.02, 0.1, 30, { size: 128 }).texture
  room.traverse((o) => { o.geometry?.dispose(); o.material?.dispose() })
  gen.dispose()
  return env
}

export function buildLights(scene, renderer) {
  scene.environment = roomLight(renderer) // lumière renvoyée par toute la salle
  scene.environmentIntensity = 0.3

  // la verrière : presque à la verticale, froide, seule à porter des ombres
  const sun = new THREE.DirectionalLight(0xeaf1ff, 1.25)
  sun.position.set(0.9, 3.4, 0.7)
  sun.castShadow = true
  sun.shadow.mapSize.set(2048, 2048) // assez fin pour l'ombre des navires sur l'eau
  Object.assign(sun.shadow.camera, { near: 2.6, far: 5 })
  sun.shadow.bias = -0.0002
  scene.add(sun, sun.target)
  // L'ombre suit la vue : sa carte ne couvre que ce que la caméra montre, donc elle gagne en finesse à mesure qu'on s'approche, au même prix.
  const toSun = sun.position.clone(), sunDir = toSun.clone().normalize()
  const sunX = new THREE.Vector3(0, 1, 0).cross(sunDir).normalize(), sunY = sunDir.clone().cross(sunX), at = new THREE.Vector3()
  const FULL = 0.72 // demi-côté qui couvre tout le plateau
  const PENUMBRA = 0.0016 // largeur de la pénombre, en unités de scène
  function aimShadow(center, reach) {
    const half = Math.min(FULL, Math.max(0.06, reach)), texel = (2 * half) / sun.shadow.mapSize.x
    at.copy(center).multiplyScalar(1 - Math.max(0, half - FULL * 0.6) / (FULL * 0.4)) // carte entière : centrée sur le plateau
    // on avance par points entiers de la carte d'ombre : sinon ses bords scintillent quand la vue glisse
    for (const axis of [sunX, sunY]) { const p = at.dot(axis); at.addScaledVector(axis, Math.round(p / texel) * texel - p) }
    sun.target.position.copy(at)
    sun.position.copy(at).add(toSun)
    const cam = sun.shadow.camera
    if (cam.right !== half) { cam.left = cam.bottom = -half; cam.right = cam.top = half; cam.updateProjectionMatrix() }
    sun.shadow.normalBias = texel * 1.5
    sun.shadow.radius = Math.min(4, Math.max(1, PENUMBRA / texel))
  }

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

  // Poussière de musée : quelques dizaines de grains qui flottent dans la colonne de jour, presque immobiles. Un seul maillage instancié.
  const DUST = 140, seed = (k) => hash(instanceIndex.add(k * 977))
  const angle = seed(1).mul(6.283), away = seed(2).sqrt().mul(0.55)
  const drift = (k, slow) => sin(time.mul(slow).add(seed(k).mul(6.283))).mul(0.05)
  const grain = vec3(angle.cos().mul(away).add(drift(4, 0.07)), seed(3).mul(1.15).add(MAP_Y + 0.12).add(drift(5, 0.05)), angle.sin().mul(away).add(drift(6, 0.06)))
  const dustMat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })
  dustMat.positionNode = grain
  dustMat.scaleNode = seed(7).mul(0.0016).add(0.0014)
  dustMat.colorNode = color(0xfff0d8)
  const speck = smoothstep(0.1, 0.5, uv().sub(0.5).length()).oneMinus()
  const clear = smoothstep(0.5, 1.1, cameraPosition.sub(grain).length()) // contre la caméra, un grain ferait une tache
  dustMat.opacityNode = speck.mul(clear).mul(sin(time.mul(0.22).add(seed(8).mul(6.283))).mul(0.25).add(0.45))
  const dust = new THREE.Sprite(dustMat)
  dust.count = DUST
  dust.frustumCulled = false
  volumes.add(dust)
  volumes.traverse((o) => { o.renderOrder = 5 })
  scene.add(volumes)
  return { update: (dt) => { beams.rotation.y += dt * 0.03 }, aimShadow }
}

// Étalonnage de l'image finale : un peu de contraste et de couleur, coins à peine assombris, et un grain d'un demi-niveau
// qui casse les bandes des dégradés sombres (faisceaux, murs de la salle).
function grade(image) {
  const c = image.rgb, luma = dot(c, vec3(0.2126, 0.7152, 0.0722))
  const rich = mix(vec3(luma), c, 1.08), curved = mix(rich, smoothstep(0, 1, rich), 0.22)
  const corner = smoothstep(0.45, 0.95, screenUV.sub(0.5).length().mul(1.25)).mul(0.28).oneMinus()
  const noise = fract(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715))).mul(52.9829189)).sub(0.5).div(255)
  return vec4(curved.mul(corner).add(noise), 1)
}

// Deux chaînes d'images. La légère, celle du mobile : une passe, un halo, l'anticrénelage. La complète, en hi poly : la même, plus
// l'occlusion ambiante (GTAO : le creux des vallées, le pied des coques) et la profondeur de champ d'une photo de maquette.
// Reflet dans l'eau : la mer est un plan, donc le rayon réfléchi est connu d'avance. On le suit dans l'image de profondeur jusqu'à
// ce qu'il passe derrière quelque chose (relief, coque) et on prend la couleur à cet endroit. Rien n'est calculé ailleurs que sur l'eau.
function mirror(depth, beauty, camera) {
  const proj = uniform(camera.projectionMatrix), unproj = uniform(camera.projectionMatrixInverse), world = uniform(camera.matrixWorld), view = uniform(camera.matrixWorldInverse)
  const STEPS = 28, SEA_Y = MAP_Y + SEA_LEVEL
  return Fn(() => {
    const out = vec3(0).toVar()
    const viewPos = (at) => getViewPosition(at, depth.sample(at).r, unproj)
    const from = world.mul(vec4(viewPos(screenUV), 1)).xyz.toVar()
    If(abs(from.y.sub(SEA_Y)).lessThan(0.0012).and(abs(from.x).lessThan(0.499)).and(abs(from.z).lessThan(0.499)), () => {
      const eye = from.sub(world.element(3).xyz).normalize().toVar()
      const ray = vec3(eye.x, eye.y.negate(), eye.z).toVar()
      const reach = float(0.24).div(ray.y.max(0.05)).min(0.5).toVar() // au-delà, le rayon a dépassé le plus haut sommet
      Loop(STEPS, ({ i }) => {
        const t = float(i).add(1).div(STEPS) // pas serrés au départ : le pied des coques et le rivage comptent le plus
        const p = view.mul(vec4(from.add(ray.mul(t.mul(t).mul(reach))), 1)).xyz.toVar()
        const at = getScreenPosition(p, proj).toVar()
        If(at.x.lessThan(0).or(at.x.greaterThan(1)).or(at.y.lessThan(0)).or(at.y.greaterThan(1)), () => { Break() })
        const behind = viewPos(at).z.sub(p.z).toVar(), thick = t.mul(reach).mul(2.6 / STEPS).add(0.003) // au moins la longueur du pas : rien ne passe entre deux
        If(behind.greaterThan(0.0004).and(behind.lessThan(thick)), () => {
          // on affine : le vrai point de contact est entre le pas d'avant et celui-ci
          const low = t.sub(1 / STEPS).toVar(), high = t.toVar()
          Loop(4, () => {
            const mid = low.add(high).mul(0.5).toVar(), q = view.mul(vec4(from.add(ray.mul(mid.mul(mid).mul(reach))), 1)).xyz.toVar()
            at.assign(getScreenPosition(q, proj))
            If(viewPos(at).z.greaterThan(q.z), () => { high.assign(mid) }).Else(() => { low.assign(mid) })
          })
          const rim = at.mul(at.oneMinus()).mul(16).clamp(0, 1) // un reflet pris au bord de l'écran s'efface
          out.assign(beauty.sample(at).rgb.min(2).mul(rim.x.mul(rim.y)).mul(t.oneMinus().mul(0.6).add(0.4)))
          Break()
        })
      })
    })
    return out
  })()
}

export function buildPipeline(renderer, scene, camera) {
  const chain = (scenePass, image) => {
    const p = new THREE.RenderPipeline(renderer)
    // Anticrénelage : MSAA 4× sur la passe (arêtes des maillages) puis FXAA sur l'image finale (traits dessinés dans les shaders).
    p.outputColorTransform = false
    p.outputNode = grade(fxaa(renderOutput(image.add(bloom(image, 0.32, 0.5, 0.95)))))
    return p
  }
  const strength = uniform(0), focus = uniform(1), depthOfField = uniform(1), blur = uniform(0)
  let radius = null
  const buildLight = () => { const p = pass(scene, camera, { samples: 4 }); return chain(p, p.getTextureNode('output')) }
  const buildFull = () => {
    const pre = pass(scene, camera) // la profondeur des seuls objets pleins : ni nuages ni faisceaux
    pre.transparent = false
    const depth = pre.getTextureNode('depth')
    const gtao = ao(depth, null, camera)
    gtao.resolutionScale = 0.5
    gtao.scale.value = 1.6
    radius = gtao.radius
    // une seule image pour les deux : le reflet de l'eau dans les couleurs, l'occlusion dans la quatrième composante
    const soft = rtt(vec4(mirror(depth, pre.getTextureNode('output'), camera).mul(strength), denoise(gtao.getTextureNode(), depth, null, camera).r))
    soft.setResolutionScale(1 / renderer.getPixelRatio()) // à la densité logique de l'écran : ni l'ombre de contact ni un reflet n'ont besoin de plus
    seaMirror.value = soft.renderTarget.texture // branchée avant la préparation, pour que la mer n'ait pas à être refaite ensuite
    const p = pass(scene, camera, { samples: 4 })
    // l'occlusion entre dans l'éclairage des matériaux pleins : nuages et halos, dessinés par-dessus, n'en prennent pas l'ombre
    p.contextNode = builtinAOContext(mix(float(1), soft.sample(screenUV).a, strength))
    const built = chain(p, dof(p.getTextureNode('output'), pre.getViewZNode(), focus, depthOfField, blur))
    return { built, compile: async () => { await pre.compileAsync(renderer); await p.compileAsync(renderer) } }
  }
  // Préparer la chaîne complète prend quelques secondes (tous les matériaux changent) : on le fait en arrière-plan. Pendant ce temps la
  // chaîne légère continue d'afficher, en rendant au moteur, après chaque image, les réglages dont la préparation se sert.
  const plain = renderer.contextNode
  let light = null, full = null, ready = false, k = 0
  function renderLight() {
    const target = renderer.getRenderTarget(), mrt = renderer.getMRT(), context = renderer.contextNode
    renderer.setRenderTarget(null)
    renderer.setMRT(null)
    renderer.contextNode = plain
    ;(light ??= buildLight()).render()
    renderer.setRenderTarget(target)
    renderer.setMRT(mrt)
    renderer.contextNode = context
  }
  return {
    // `hi` : la chaîne complète ; ses effets montent et redescendent en douceur. `dist` : distance de la caméra au point visé,
    // `reach` : la taille de ce qu'on regarde (les deux diffèrent en vue de dessus, prise de très loin).
    render(dt, hi, dist, reach) {
      if (hi && !full) {
        full = buildFull()
        full.compile().catch((e) => console.warn(e)).then(() => { ready = true })
      }
      k = Math.min(1, Math.max(0, k + (hi && ready ? dt : -dt) / 0.6))
      if (k === 0) return renderLight()
      const e = k * k * (3 - 2 * k)
      strength.value = e
      blur.value = e * 1.6
      focus.value = dist
      depthOfField.value = reach * 1.5
      radius.value = Math.max(0.006, reach * 0.035)
      full.built.render()
    },
  }
}
