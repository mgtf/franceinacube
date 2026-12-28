import * as THREE from 'three/webgpu'
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js'
import { float, fract, mix, sin, cos, time, uniform, uv, vec2, vec3, vec4, varying, texture, instanceIndex, positionLocal, positionGeometry, screenCoordinate, attribute, cameraProjectionMatrix, cameraViewMatrix, dot, modelViewMatrix } from 'three/tsl'
import { SUN_DIR, KEY_DIR } from '../shared.js'

// Ciel observé (SYNOP, Météo-France) en habillage de jeu vidéo : nuages cotonneux en volume, flèches de vent, pluie, nappes de brouillard, éclairs rares.
// Tout est instancié et animé dans le shader ; seul l'éclair est piloté en JS. La scène reste calme : mouvements lents, peu d'objets.
// Hauteur d'un nuage : la base mesurée est une hauteur au-dessus du sol, on la pose donc sur le relief de la station.
// Échelle amplifiée comme le relief, et resserrée vers le haut : 30 m rase le sol, 500 m, 1 000 m et 2 000 m sont bien étagés, 4 000 m plafonne.
const CLOUD_MIN = 0.035, CLOUD_SPAN = 0.36
const cloudLift = (h) => CLOUD_MIN + CLOUD_SPAN * (1 - Math.exp(-(h ?? 1500) / 1500))
const CLOUD_OPACITY = 0.22 // d'un seul flocon ; ils s'additionnent au cœur du nuage
export const skyFade = uniform(1) // les nuages s'effacent quand on regarde un élément de près
export const skyShow = uniform(1) // 1 calque allumé, 0 éteint : vent, pluie, brouillard et éclairs s'effacent en fondu entre les deux
export const skyGone = uniform(0) // 0 calque allumé, 1 éteint, linéaire : chaque nuage en tire son propre départ

// Départ d'un nuage quand on éteint le ciel : un moment, une durée et une manière tirés de son numéro.
// 0 se dissout par les bords · 1 file avec le vent · 2 monte en s'étalant · 3 s'effondre flocon par flocon.
const hash = (x, k) => fract(sin(x.mul(12.9898).add(k * 78.233)).mul(43758.5453))
function exitOf(phase) {
  // presque tous partent tout de suite, chacun sur sa durée ; la course est amortie : vive au début, très douce à la fin
  const t = float(1).sub(skyGone.sub(hash(phase, 1).mul(0.15)).div(hash(phase, 2).mul(0.3).add(0.55)).clamp(0, 1)).pow(3).oneMinus()
  const mode = hash(phase, 3).mul(4).floor()
  const is = (k) => float(1).sub(mode.sub(k).abs().min(1))
  return { t, w: [is(0), is(1), is(2), is(3)] }
}

// Un relevé du fichier → la liste de stations que la scène dessine.
export function skyFrame(sky, i) {
  const t = sky.times[i]
  const stations = []
  sky.stations.forEach((place, k) => { const o = t.obs[k]; if (o) stations.push({ ...place, ...Object.fromEntries(sky.fields.map((f, j) => [f, o[j]])) }) })
  return { time: t.time, stations }
}

// Précipitations : 1 bruine, 2 pluie, 3 averse, 4 neige (type donné par le relevé), intensité en mm par heure.
export const KINDS = ['', 'bruine', 'pluie', 'averse', 'neige']
const darkness = (st) => (st.storm ? 1 : st.p === 2 || st.p === 3 ? 0.6 : st.p === 1 ? 0.3 : st.p === 4 ? 0.2 : 0)

// ?meteo=demo : bruine, pluie, averse, neige et orage ajoutés à la main sur le quart sud-ouest, pour voir tous les effets
export function demoSky(frame) {
  const stations = frame.stations.map((s, i) => {
    if (!(s.x < -0.1 && s.z > 0.05)) return s
    const p = [1, 2, 3, 2, 4][i % 5]
    return { ...s, p, rr: [0.2, 1.5, 6, 4, 0.5][i % 5], n: 100, storm: p === 3 ? 1 : s.storm }
  })
  return { ...frame, demo: true, stations }
}

// Motifs des flocons : 4 taches floues de 64×64 dans une image de 128×128 à un canal, calculée au démarrage (aucun fichier).
// Chaque tache est un disque dégradé rongé par un bruit à quatre octaves : bord irrégulier, cœur plein.
let atlas = null
export function puffAtlas() {
  if (atlas) return atlas
  const N = 64, data = new Uint8Array(4 * N * N)
  const hash = (x, y, s) => { let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(s, 1274126177); h = Math.imul(h ^ (h >>> 13), 1103515245); return ((h ^ (h >>> 16)) >>> 0) / 4294967296 }
  const smooth = (t) => t * t * (3 - 2 * t)
  const noise = (x, y, s) => { const xi = Math.floor(x), yi = Math.floor(y), u = smooth(x - xi), v = smooth(y - yi); return (hash(xi, yi, s) * (1 - u) + hash(xi + 1, yi, s) * u) * (1 - v) + (hash(xi, yi + 1, s) * (1 - u) + hash(xi + 1, yi + 1, s) * u) * v }
  for (let t = 0; t < 4; t++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = (x + 0.5) / N - 0.5, v = (y + 0.5) / N - 0.5
    let f = 0, amp = 0.5, freq = 5
    for (let o = 0; o < 4; o++) { f += amp * noise(u * freq + 20, v * freq + 20, t * 7 + o); amp *= 0.5; freq *= 2 }
    const d = 1 - Math.hypot(u, v) * 2 // 1 au centre, 0 au bord du carré
    const a = Math.min(1, Math.max(0, (d + (f - 0.47) * 0.9 - 0.12) / 0.5))
    data[((y + (t >> 1) * N) * 2 * N + x + (t & 1) * N)] = Math.round(smooth(a) * Math.min(1, d * 6) * 255) // toujours nul sur le bord : pas de carré visible
  }
  atlas = new THREE.DataTexture(data, 2 * N, 2 * N, THREE.RedFormat)
  atlas.minFilter = atlas.magFilter = THREE.LinearFilter
  atlas.needsUpdate = true
  return atlas
}

// Nuages : chaque nuage part d'un gabarit de boules tiré au hasard, plat dessous et bombé dessus (invisible).
// Chaque boule devient un flocon flou tourné vers la caméra ; une enveloppe invisible porte l'ombre.
function clouds(stations, heightAt, rnd) {
  const lobes = [], sprouts = []
  let cloud = 0
  // fractale : chaque boule porte des boules plus petites sur son dessus et ses flancs, qui en portent à leur tour
  const sprout = (p, level) => {
    const k = Math.floor(rnd() * (level === 1 ? 4.6 : 2.6)) // de 0 à 4 : certaines boules restent nues, d'autres bourgeonnent
    for (let i = 0; i < k; i++) {
      // partout sauf dessous, plus souvent sur les flancs que pile au sommet ; taille et enfoncement très variables
      const a = rnd() * 6.283, b = 0.15 + Math.sqrt(rnd()) * 1.6, r = p.r * (0.26 + rnd() * 0.46), d = 0.65 + rnd() * 0.45
      const c = { ...p, x: p.x + Math.cos(a) * Math.sin(b) * p.r * d, y: p.y + Math.cos(b) * p.r * p.squash * d, z: p.z + Math.sin(a) * Math.sin(b) * p.r * d, r, squash: p.squash * (0.8 + rnd() * 0.5), sx: 0.8 + rnd() * 0.5, sz: 0.8 + rnd() * 0.5, yaw: rnd() * 3.14, alpha: p.alpha * 0.9 }
      sprouts.push(c)
      if (level < 2) sprout(c, level + 1)
    }
  }
  // un nuage par couche observée : sa hauteur est la base mesurée, sa forme suit son étage
  const layers = []
  for (const st of stations) {
    const wet = st.p > 0 || st.storm // sous la pluie ou l'orage il y a toujours un nuage, même sans nébulosité relevée
    if (!wet && (st.n == null || st.n < 20)) continue
    const n = st.n ?? 100
    layers.push({ st, h: st.h, cover: n / 100 })
    if (st.h2 != null) layers.push({ st, h: st.h2, cover: n / 160 }) // deuxième couche, plus légère
  }
  for (const { st, h, cover } of layers) {
    const wet = darkness(st)
    const low = h != null && h < 600, high = h != null && h > 4000 // bas : nappe basse et large · haut : voile fin et étiré · entre les deux : amas bombé
    const R = (0.013 + cover * 0.006 + wet * 0.004) * (high ? 0.8 : 1) * (0.7 + rnd() * 0.6), grey = [1, 0.5, 0.17, 0.17, 0.6][st.storm ? 0 : st.p] * (st.storm ? 0.05 : 1) // valeurs linéaires, donc très basses : bruine gris clair, pluie gris ardoise, orage presque noir
    const count = 2 + Math.round(cover * 2 + rnd() * 2) // 2 à 6 grosses boules : plus le ciel est couvert, plus le nuage est fourni
    const yaw = rnd() * Math.PI, ax = Math.cos(yaw), az = Math.sin(yaw), long = (1.1 + rnd() * 0.9) * (low ? 1.3 : high ? 1.7 : 1) // allongé dans un sens au hasard
    const flat = low ? 0.55 : high ? 0.35 : 1, alpha = (high ? 0.55 : 1) * (1 + wet * 1.2) // un nuage sombre doit rester dense pour se lire sur la carte
    const y0 = heightAt(st.x, st.z) + cloudLift(h)
    const clump = rnd() < 0.45 // une fois sur deux le nuage est un tas, sinon une traînée
    for (let i = 0; i < count; i++) {
      const t = count > 1 ? (i / (count - 1)) * 2 - 1 : 0 // d'un bout à l'autre du nuage
      const along = (clump ? (rnd() - 0.5) * 1.5 : t + (rnd() - 0.5) * 0.5) * R * long, side = (rnd() - 0.5) * R * (clump ? 1.8 : 0.9)
      const r = R * (clump ? 1 : 1 - 0.45 * t * t) * (0.55 + rnd() * 0.7) // traînée : grosses boules au milieu, petites aux bouts
      const lobe = { x: st.x + ax * along - az * side, y: y0 + r * (0.4 + rnd() * 0.5) * flat, z: st.z + az * along + ax * side, r, squash: (0.5 + rnd() * 0.4) * flat, sx: 0.8 + rnd() * 0.6, sz: 0.8 + rnd() * 0.4, yaw: rnd() * 3.14, grey, alpha, cloud, base: y0 }
      lobes.push(lobe)
      sprout(lobe, 1)
    }
    cloud++
  }
  if (!lobes.length) return null
  // vent moyen : tous les nuages se balancent doucement dans son axe
  let wx = 0, wz = 0
  for (const s of stations) if (s.ff != null && s.dd != null) { wx -= Math.sin(s.dd * Math.PI / 180) * s.ff; wz += Math.cos(s.dd * Math.PI / 180) * s.ff }
  const wl = Math.hypot(wx, wz) || 1
  // un nuage bouge d'un seul bloc : balancement lent dans l'axe du vent, léger flottement
  const moveOf = (phase) => vec3(wx / wl, 0, wz / wl).mul(sin(time.mul(0.1).add(phase)).mul(0.008)).add(vec3(0, sin(time.mul(0.16).add(phase.mul(2.7))).mul(0.002), 0))

  // Flocons : un carré flou par boule du gabarit, toujours face à la caméra. C'est leur superposition qui fait le nuage :
  // cœur dense là où ils s'empilent, bords effilochés là où il n'en reste qu'un. Aucune surface, donc aucun contour net.
  const all = [...lobes, ...sprouts]
  const top = [] // sommet de chaque nuage, pour éclairer le haut et griser le ventre
  for (const l of all) top[l.cloud] = Math.max(top[l.cloud] ?? -1e9, l.y + l.r * l.squash)
  const quad = new THREE.PlaneGeometry(1, 1).deleteAttribute('normal') // peu d'attributs : le GPU en accepte 8 par maillage
  const inst = (name, size, f) => quad.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(all.flatMap(f)), size))
  inst('center', 3, (l) => [l.x, l.y, l.z])
  inst('shape', 4, (l) => [l.r * l.sx * 2.9, l.r * Math.max(l.squash, l.sx * 0.62) * 2.9, l.cloud * 0.37, l.alpha]) // largeur, hauteur (plus que la boule : le flocon s'éteint avant son bord), phase du nuage, densité
  inst('look', 4, (l, i) => [rnd() * 6.283, i % 4, Math.min(1, Math.max(0, (l.y - l.base) / Math.max(1e-4, top[l.cloud] - l.base))), l.grey]) // angle, motif, hauteur dans le nuage, teinte
  const puff = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false })
  const look = attribute('look', 'vec4'), shape = attribute('shape', 'vec4'), ang = look.x.add(sin(time.mul(0.05).add(look.x.mul(7))).mul(0.25)) // chaque flocon tourne à peine : le nuage se remodèle très lentement
  const corner = positionGeometry.xy.mul(shape.xy)
  const turned = vec2(corner.x.mul(cos(ang)).sub(corner.y.mul(sin(ang))), corner.x.mul(sin(ang)).add(corner.y.mul(cos(ang))))
  const { t: out, w } = exitOf(shape.z)
  const lag = look.x.div(6.283) // un flocon après l'autre, dans le même nuage
  const fall = out.mul(1.6).sub(lag.mul(0.6)).clamp(0, 1) // effondrement
  const away = vec3(wx / wl, 0, wz / wl).mul(out.mul(out).mul(lag.mul(0.5).add(0.75)).mul(0.07)).mul(w[1]) // file avec le vent, en s'étirant
    .add(vec3(0, out.mul(0.05).mul(w[2]), 0)) // monte
  const grow = float(1).add(out.mul(0.8).mul(w[2])).sub(fall.mul(w[3]))
  puff.vertexNode = cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(attribute('center', 'vec3').add(moveOf(shape.z)).add(away), 1)).add(vec4(turned.mul(grow), 0, 0)))
  const tile = vec2(look.y.mod(2), look.y.div(2).floor())
  const density = texture(puffAtlas(), uv().add(tile).mul(0.5)).r
  const o = varying(out)
  const eaten = density.sub(o).div(o.oneMinus().add(0.001)).clamp(0, 1) // dissolution : le motif est rongé par ses parties les plus claires
  const keep = varying(w[0]).add(varying(w[1]).mul(o.oneMinus())).add(varying(w[2]).mul(o.oneMinus().pow(2))).add(varying(w[3]))
  puff.opacityNode = mix(density, eaten, varying(w[0])).mul(keep).mul(CLOUD_OPACITY).mul(varying(shape.w)).mul(skyFade)
  const height = varying(look.z.add(turned.y.mul(14))).clamp(0, 1) // haut du nuage et haut de chaque flocon : au soleil
  // Volume : chaque flocon est éclairé comme une boule, par la verrière (du dessus) et par le projecteur chaud (un flanc doré) ;
  // là où il s'effiloche, la lumière le traverse et l'éclaircit.
  const side = varying(turned.div(shape.xy).mul(2)), round = vec3(side, side.dot(side).oneMinus().max(0.05).sqrt()).normalize()
  const lit = (d) => dot(round, varying(cameraViewMatrix.mul(vec4(d.x, d.y, d.z, 0)).xyz)).mul(0.5).add(0.5)
  const glow = lit(SUN_DIR).mul(0.42).add(0.58), gold = vec3(1, 0.62, 0.3).mul(lit(KEY_DIR).pow(3).mul(0.14)), thin = density.oneMinus().mul(0.08)
  puff.colorNode = mix(vec3(0.42, 0.48, 0.58), vec3(1, 0.98, 0.95), height.mul(height.oneMinus().mul(0.6).add(0.4)).add(height.mul(0.25)).clamp(0, 1)).mul(glow.add(thin)).add(gold).mul(varying(look.w))
  const puffs = new THREE.InstancedMesh(quad, puff, all.length)
  puffs.frustumCulled = false

  // L'ombre portée ne peut pas venir de carrés tournés vers la caméra : une enveloppe invisible la porte.
  const mat = new THREE.MeshBasicNodeMaterial({ colorWrite: false, depthWrite: false })
  mat.positionNode = positionLocal.add(moveOf(attribute('phase', 'float')))
  // ombre très légère : l'enveloppe n'écrit qu'un point sur quatre dans la carte d'ombre, le filtrage en fait un voile
  // Trame ordonnée 4×4 : allumé, 4 points sur 16 (un sur quatre) ; quand son nuage s'en va, 3, 2, 1 puis 0 : l'ombre s'efface avec lui.
  const px = screenCoordinate.xy.floor()
  const bayer2 = (v) => v.x.sub(v.y).abs().mul(2).add(v.y) // [[0, 2], [3, 1]]
  const bayer4 = bayer2(px.mod(2)).mul(4).add(bayer2(px.div(2).floor().mod(2))).add(0.5).div(16)
  mat.maskShadowNode = bayer4.lessThan(exitOf(attribute('phase', 'float')).t.oneMinus().mul(0.25)) // chaque ombre part avec son nuage

  // Enveloppe : on part d'une sphère à facettes centrée dans le nuage et on pousse chaque sommet jusqu'à la surface
  // la plus lointaine du gabarit dans sa direction.
  const ball = mergeVertices(new THREE.IcosahedronGeometry(1, 2).deleteAttribute('normal').deleteAttribute('uv'))
  const dirs = ball.attributes.position.array, ballIndex = ball.index.array, V = dirs.length / 3
  const near = Array.from({ length: V }, () => new Set()) // voisins de chaque sommet, pour lisser
  for (let k = 0; k < ballIndex.length; k += 3) for (let e = 0; e < 3; e++) { near[ballIndex[k + e]].add(ballIndex[k + (e + 1) % 3]); near[ballIndex[k + (e + 1) % 3]].add(ballIndex[k + e]) }
  let far = new Float32Array(V), tmp = new Float32Array(V)
  const byCloud = []
  for (const l of [...lobes, ...sprouts]) (byCloud[l.cloud] ??= []).push(l)
  const pos = new Float32Array(byCloud.length * V * 3), ph = new Float32Array(byCloud.length * V), al = new Float32Array(byCloud.length * V), gr = new Float32Array(byCloud.length * V)
  const index = new Uint32Array(byCloud.length * ballIndex.length)
  byCloud.forEach((list, c) => {
    // centre : barycentre des boules, pondéré par leur volume
    let cx = 0, cy = 0, cz = 0, w = 0, rmax = 0
    for (const l of list) { const k = l.r ** 3; cx += l.x * k; cy += l.y * k; cz += l.z * k; w += k; rmax = Math.max(rmax, l.r) }
    cx /= w; cy /= w; cz /= w
    const floor = list[0].base // ventre plat, à la hauteur de base mesurée
    for (let v = 0; v < V; v++) {
      const dx = dirs[v * 3], dy = dirs[v * 3 + 1], dz = dirs[v * 3 + 2]
      let f = rmax * 0.3 // garde-fou si le centre tombe hors de toute boule
      for (const l of list) { // rayon contre ellipsoïde : on se ramène à une sphère unité dans le repère de la boule
        const cs = Math.cos(l.yaw), sn = Math.sin(l.yaw), ex = l.r * l.sx, ey = l.r * l.squash, ez = l.r * l.sz
        const ox = cx - l.x, oy = cy - l.y, oz = cz - l.z
        const px = (ox * cs - oz * sn) / ex, py = oy / ey, pz = (ox * sn + oz * cs) / ez
        const qx = (dx * cs - dz * sn) / ex, qy = dy / ey, qz = (dx * sn + dz * cs) / ez
        const A = qx * qx + qy * qy + qz * qz, B = px * qx + py * qy + pz * qz, C = px * px + py * py + pz * pz - 1
        const D = B * B - A * C
        if (D > 0) f = Math.max(f, (-B + Math.sqrt(D)) / A)
      }
      far[v] = f
    }
    for (let pass = 0; pass < 2; pass++) { // deux passes de lissage : plus d'arêtes vives ni de pointes là où un rayon frôle une boule
      for (let v = 0; v < V; v++) { let sum = 0; for (const n of near[v]) sum += far[n]; tmp[v] = far[v] * 0.45 + (sum / near[v].size) * 0.55 }
      ;[far, tmp] = [tmp, far]
    }
    for (let v = 0; v < V; v++) {
      const dx = dirs[v * 3], dy = dirs[v * 3 + 1], dz = dirs[v * 3 + 2]
      const i = c * V + v
      pos[i * 3] = cx + dx * far[v]
      pos[i * 3 + 1] = Math.max(floor, cy + dy * far[v])
      pos[i * 3 + 2] = cz + dz * far[v]
      ph[i] = c * 0.37 // un nuage bouge d'un seul bloc
      al[i] = list[0].alpha
      gr[i] = list[0].grey
    }
    for (let k = 0; k < ballIndex.length; k++) index[c * ballIndex.length + k] = ballIndex[k] + c * V
  })
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  g.setAttribute('phase', new THREE.BufferAttribute(ph, 1))
  g.setIndex(new THREE.BufferAttribute(index, 1))
  const shadow = new THREE.Mesh(g, mat)
  shadow.castShadow = true
  shadow.frustumCulled = false
  const group = new THREE.Group()
  group.add(shadow, puffs)
  return group
}

// Vent : un chevron plat par station, pointé dans le sens du vent, qui glisse et s'efface en boucle. Plus le vent est fort, plus il est long et rapide.
function wind(stations, heightAt) {
  const list = stations.filter((s) => s.ff >= 1 && s.dd != null)
  if (!list.length) return null
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0.5, 0, 0, -0.5, 0, 0.32, -0.2, 0, 0, 0.5, 0, 0, -0.2, 0, 0, -0.5, 0, -0.32]), 3))
  g.setAttribute('speed', new THREE.InstancedBufferAttribute(new Float32Array(list.map((s) => 0.12 + Math.min(s.ff, 14) * 0.022)), 1))
  const dirs = list.flatMap((s) => { const dd = s.dd * Math.PI / 180, l = 0.02 + Math.min(s.ff, 14) * 0.003; return [-Math.sin(dd) * l, 0, Math.cos(dd) * l] }) // course du chevron, dans le sens du vent
  g.setAttribute('dir', new THREE.InstancedBufferAttribute(new Float32Array(dirs), 3))
  const mat = new THREE.MeshBasicNodeMaterial({ color: 0xbfe9ff, transparent: true, depthWrite: false, side: THREE.DoubleSide })
  const t = fract(time.mul(attribute('speed', 'float')).add(float(instanceIndex).mul(0.618)))
  mat.positionNode = positionLocal.add(attribute('dir', 'vec3').mul(t.sub(0.5)))
  mat.opacityNode = sin(t.mul(Math.PI)).mul(0.13).mul(skyShow) // à peine visible
  const mesh = new THREE.InstancedMesh(g, mat, list.length)
  const o = new THREE.Object3D()
  list.forEach((s, i) => {
    const dd = s.dd * Math.PI / 180
    o.position.set(s.x, heightAt(s.x, s.z) + 0.022, s.z)
    o.rotation.set(0, Math.atan2(-Math.cos(dd), -Math.sin(dd)), 0) // dd = direction d'où vient le vent
    o.scale.setScalar(0.011 + Math.min(s.ff, 14) * 0.0016)
    o.updateMatrix()
    mesh.setMatrixAt(i, o.matrix)
  })
  mesh.frustumCulled = false
  return mesh
}

// Pluie : quelques traits fins qui tombent du nuage, en boucle, sous chaque station où il pleut.
// Chaque type tombe à sa façon : la bruine en traits courts, fins et lents ; la pluie en traits d'autant plus longs, denses et rapides
// qu'il tombe de millimètres par heure ; l'averse comme une forte pluie qui va et vient ; la neige en points blancs lents qui dérivent.
function rain(stations, heightAt, rnd) {
  const drops = []
  stations.forEach((s, k) => {
    if (!s.p) return
    const mm = Math.min(8, Math.max(s.rr ?? 0, 0.2) * (s.p === 3 ? 1.5 : 1)), top = heightAt(s.x, s.z) + cloudLift(s.h) // la pluie part de la base du nuage de la station
    const look = s.p === 1 ? { n: 12, w: 0.0009, len: 0.007, speed: 0.28, op: 0.6 }
      : s.p === 4 ? { n: 16, w: 0.0028, len: 0.0028, speed: 0.1, op: 0.9 }
        : { n: Math.round(9 + mm * 4), w: 0.0013 + mm * 0.00008, len: 0.014 + mm * 0.003, speed: 0.5 + mm * 0.07, op: 0.75 + mm * 0.03 }
    for (let i = 0; i < look.n; i++) { const a = rnd() * 6.283, r = Math.sqrt(rnd()) * 0.028; drops.push({ x: s.x + Math.cos(a) * r, z: s.z + Math.sin(a) * r, top, k, p: s.p, ...look }) }
  })
  if (!drops.length) return null
  const g = new THREE.BoxGeometry(1, 1, 1).deleteAttribute('normal').deleteAttribute('uv')
  g.setAttribute('drop', new THREE.InstancedBufferAttribute(new Float32Array(drops.flatMap((d) => [Math.max(0.01, d.top - heightAt(d.x, d.z)), d.speed, d.op, d.p])), 4)) // chute, vitesse, opacité, type
  g.setAttribute('station', new THREE.InstancedBufferAttribute(new Float32Array(drops.map((d) => d.k)), 1))
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false })
  const drop = attribute('drop', 'vec4'), station = attribute('station', 'float')
  const t = fract(time.mul(drop.y).add(float(instanceIndex).mul(0.731)))
  const snow = drop.w.greaterThan(3.5).toFloat(), shower = drop.w.sub(3).abs().lessThan(0.5).toFloat()
  const drift = sin(time.mul(0.9).add(float(instanceIndex))).mul(0.005).mul(snow) // la neige dérive en tombant
  mat.positionNode = positionLocal.sub(vec3(drift, t.mul(drop.x), 0))
  const gust = sin(time.mul(0.35).add(station.mul(1.7))).mul(0.5).add(0.5) // l'averse va et vient, station par station
  mat.opacityNode = varying(sin(t.mul(Math.PI)).mul(drop.z).mul(mix(float(1), gust.mul(gust).mul(0.85).add(0.15), shower))).mul(skyShow)
  const mesh = new THREE.InstancedMesh(g, mat, drops.length)
  const o = new THREE.Object3D(), water = new THREE.Color(0.75, 1.0, 1.5), flake = new THREE.Color(1.3, 1.3, 1.35) // un peu plus clair que blanc : le halo les fait ressortir
  drops.forEach((d, i) => {
    o.position.set(d.x, d.top, d.z)
    o.scale.set(d.w, d.len, d.w)
    o.updateMatrix()
    mesh.setMatrixAt(i, o.matrix)
    mesh.setColorAt(i, d.p === 4 ? flake : water)
  })
  mesh.frustumCulled = false
  return mesh
}

// Brouillard : trois nappes rondes et floues posées sur le terrain, qui respirent lentement.
function fog(stations, heightAt) {
  const list = stations.filter((s) => s.fog)
  if (!list.length) return null
  const g = new THREE.CircleGeometry(1, 14).rotateX(-Math.PI / 2)
  const mat = new THREE.MeshBasicNodeMaterial({ color: 0xe4ebf2, transparent: true, depthWrite: false })
  const edge = uv().sub(0.5).length().mul(2).oneMinus().clamp(0, 1) // plein au centre, nul au bord
  mat.opacityNode = edge.mul(edge).mul(sin(time.mul(0.3).add(float(instanceIndex).mul(1.9))).mul(0.12).add(0.34)).mul(skyShow)
  mat.positionNode = positionLocal.add(vec3(sin(time.mul(0.17).add(float(instanceIndex))).mul(0.006), 0, 0))
  const mesh = new THREE.InstancedMesh(g, mat, list.length * 3)
  const o = new THREE.Object3D()
  list.forEach((s, i) => {
    for (let k = 0; k < 3; k++) {
      const dx = (k - 1) * 0.014, dz = (k % 2) * 0.012 - 0.006
      o.position.set(s.x + dx, heightAt(s.x + dx, s.z + dz) + 0.01 + k * 0.006, s.z + dz)
      o.scale.setScalar(0.036 - k * 0.006)
      o.updateMatrix()
      mesh.setMatrixAt(i * 3 + k, o.matrix)
    }
  })
  mesh.frustumCulled = false
  return mesh
}

// Éclair : un seul zigzag lumineux (deux rubans croisés), redessiné à chaque coup, visible une fraction de seconde.
function bolt() {
  const SEG = 6
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(SEG * 2 * 6 * 3), 3))
  const mesh = new THREE.Mesh(g, new THREE.MeshBasicNodeMaterial({ color: new THREE.Color(2.6, 2.8, 3.6), side: THREE.DoubleSide, transparent: true, depthWrite: false }))
  mesh.material.opacityNode = skyShow
  mesh.visible = false
  mesh.frustumCulled = false
  mesh.userData.strike = (x, z, top, ground, rnd) => {
    const pts = []
    for (let i = 0; i <= SEG; i++) {
      const k = i / SEG, j = i && i < SEG ? 0.014 : 0
      pts.push([x + (rnd() - 0.5) * j * 2, top + (ground - top) * k, z + (rnd() - 0.5) * j * 2])
    }
    const p = g.attributes.position.array, W = 0.0032
    let n = 0
    const quad = (a, b, dx, dz) => {
      for (const [q, s] of [[a, -1], [b, -1], [b, 1], [a, -1], [b, 1], [a, 1]]) { p[n++] = q[0] + dx * s; p[n++] = q[1]; p[n++] = q[2] + dz * s }
    }
    for (let i = 0; i < SEG; i++) { quad(pts[i], pts[i + 1], W, 0); quad(pts[i], pts[i + 1], 0, W) }
    g.attributes.position.needsUpdate = true
  }
  return mesh
}

export function buildSky(sky, heightAt, { still = false, onStrike = null } = {}) {
  let seed = 11
  const rnd = () => { // mulberry32 : tirages bien mélangés, identiques d'un chargement à l'autre
    let t = (seed += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const group = new THREE.Group()
  const cl = clouds(sky.stations, heightAt, rnd)
  for (const m of [cl, wind(sky.stations, heightAt), rain(sky.stations, heightAt, rnd), fog(sky.stations, heightAt)]) if (m) group.add(m)

  // Éclairs : uniquement sur les stations que le relevé donne en orage. Sans orage relevé, pas d'éclair.
  const storms = sky.stations.filter((s) => s.storm)
  const flash = bolt()
  group.add(flash)
  let wait = 4, lit = 0 // le premier éclair arrive vite, les suivants sont rares
  const strike = () => { const s = storms[Math.floor(rnd() * storms.length)]; const g = heightAt(s.x, s.z); flash.userData.strike(s.x, s.z, g + cloudLift(s.h) + 0.008, g, rnd); onStrike?.(s) } // part du ventre du nuage
  if (still && storms.length) { strike(); flash.visible = true } // capture : l'éclair est figé
  group.userData.update = (dt) => {
    if (still || !storms.length) return
    if (lit > 0) { // un coup : deux éclats brefs
      lit -= dt
      flash.visible = lit > 0 && !(lit > 0.3 && lit < 0.36) && !(lit > 0.12 && lit < 0.17) // trois éclats sur une demi-seconde
      return
    }
    wait -= dt
    if (wait > 0) return
    strike()
    lit = 0.5
    wait = 12 + rnd() * 14 // rare : la scène reste calme
  }
  return group
}
