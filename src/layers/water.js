import * as THREE from 'three/webgpu'
import { abs, color, mix, smoothstep, texture, uniform, positionWorld } from 'three/tsl'

// Fleuves, rivières et lacs (BD Carthage) : pas de maillage. Les tracés du fichier sont dessinés une fois dans une texture
// d'un octet par point, que le terrain lit pour se colorer en eau : l'eau suit le relief à tous les niveaux de détail.
// De près, un second dessin des mêmes tracés, resserré autour de l'élément visé, prend le relais : les traits s'affinent.
export const waterOn = uniform(0)

const N = 2048 // ~640 m par point sur le plateau ; le bord adouci reste net de près (lecture lissée puis seuil)
// le dessin de près : une fenêtre autour de l'élément visé, redessinée quand il change. Elle doit couvrir l'écran : plus de points sur un grand écran
const NEAR_N = Math.max(innerWidth, innerHeight) > 1100 ? 1536 : 1024
const WIDTH = [0, 2.7, 1.8, 1.15] // largeur du trait par classe de cours d'eau, en points : volontairement élargie, comme le relief
const TEXEL_PX = 1.7 // de près, un point du dessin couvre à peu près ce nombre de pixels : un fleuve garde la même largeur à l'écran
const COVER = 4.4 // la fenêtre fait au moins ce nombre de rayons de l'élément : il y tient avec ses abords
const NO_GAIN = 0.45 // côté de fenêtre à partir duquel le dessin de près n'apporterait rien (la carte entière fait 1 en 2048 points)
const sheet = (n) => {
  const t = new THREE.DataTexture(new Uint8Array(n * n), n, n, THREE.RedFormat)
  t.magFilter = THREE.LinearFilter
  t.minFilter = THREE.LinearMipmapLinearFilter // vus de loin, les traits fins s'effacent d'eux-mêmes : seuls les fleuves restent
  t.generateMipmaps = true
  t.needsUpdate = true
  return t
}
const tex = sheet(N), nearTex = sheet(NEAR_N)
const nearWin = uniform(new THREE.Vector3(0, 0, 1)) // la fenêtre de près : centre (x, z) et inverse du côté
const nearK = uniform(0) // part du dessin de près : 0 loin, 1 au plus près

// Couleur du sol → couleur avec l'eau, et rugosité (l'eau brille un peu). `ground` : la couleur du terrain à cet endroit.
export function waterOver(ground) {
  // Les deux dessins se mélangent avant le seuil : le bord du trait large recule peu à peu vers le trait fin, sans saute.
  const at = positionWorld.xz.sub(nearWin.xy).mul(nearWin.z), inside = smoothstep(0.4, 0.5, abs(at)).oneMinus() // le bord de la fenêtre rejoint le dessin d'ensemble
  const w = mix(texture(tex, positionWorld.xz.add(0.5)).r, texture(nearTex, at.add(0.5)).r, inside.x.mul(inside.y).mul(nearK))
  const wet = smoothstep(0.36, 0.54, w).mul(waterOn)
  const bank = smoothstep(0.1, 0.36, w).mul(waterOn) // une berge un peu plus sombre détache l'eau des terrains clairs
  return { color: mix(ground.mul(mix(1, 0.78, bank)), color(0x2c82ad), wet), roughness: mix(0.85, 0.3, wet), wet }
}

// `bin` : [nLignes u32][nLacs u32] · lignes : [classe u8][nPts u16][x u16, z u16]… · lacs : [nAnneaux u8]{[nPts u16][x, z]…}
// On en garde un index : pour chaque tracé, où il commence et son emprise, pour ne redessiner de près que ceux de la fenêtre.
let src = null
function index(bin) {
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  let o = 8
  const box = (b) => { // un tracé : on le saute en élargissant l'emprise `b`
    const n = view.getUint16(o, true)
    o += 2
    for (let q = 0; q < n; q++, o += 4) {
      const x = view.getUint16(o, true), z = view.getUint16(o + 2, true)
      if (x < b[0]) b[0] = x
      if (z < b[1]) b[1] = z
      if (x > b[2]) b[2] = x
      if (z > b[3]) b[3] = z
    }
    return b
  }
  const lines = [[], [], [], []], lakes = [] // les lignes par classe : un seul tracé du canevas par largeur
  for (let l = view.getUint32(0, true); l > 0; l--) {
    const c = view.getUint8(o++), at = o
    lines[c].push({ at, box: box([65535, 65535, 0, 0]) })
  }
  for (let l = view.getUint32(4, true); l > 0; l--) {
    const at = o, b = [65535, 65535, 0, 0]
    for (let r = view.getUint8(o++); r > 0; r--) box(b)
    lakes.push({ at, box: b })
  }
  return { view, lines, lakes }
}

// Dessine les tracés d'une fenêtre carrée du plateau (centre, côté) dans `n`² points : `a` reçoit le résultat, `b` sert de brouillon.
function raster(ctx, n, cx, cz, size, a, b) {
  const { view, lines, lakes } = src, s = n / (65535 * size), ox = ((size / 2 - cx - 0.5) * n) / size, oz = ((size / 2 - cz - 0.5) * n) / size
  const pad = (4 * 65535 * size) / n // marge : la largeur des traits
  const x0 = (cx - size / 2 + 0.5) * 65535 - pad, x1 = (cx + size / 2 + 0.5) * 65535 + pad, z0 = (cz - size / 2 + 0.5) * 65535 - pad, z1 = (cz + size / 2 + 0.5) * 65535 + pad
  const seen = (e) => e.box[0] <= x1 && e.box[2] >= x0 && e.box[1] <= z1 && e.box[3] >= z0
  let o = 0
  const path = () => { // un tracé : ses points, à la suite du chemin en cours
    const p = view.getUint16(o, true)
    o += 2
    for (let q = 0; q < p; q++, o += 4) ctx[q ? 'lineTo' : 'moveTo'](view.getUint16(o, true) * s + ox, view.getUint16(o + 2, true) * s + oz)
  }
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, n, n)
  ctx.strokeStyle = ctx.fillStyle = '#fff'
  ctx.lineCap = ctx.lineJoin = 'round'
  for (let c = 1; c < lines.length; c++) {
    ctx.beginPath()
    for (const e of lines[c]) if (seen(e)) { o = e.at; path() }
    ctx.lineWidth = WIDTH[c]
    ctx.stroke()
  }
  ctx.lineWidth = 1
  for (const e of lakes) {
    if (!seen(e)) continue
    o = e.at
    ctx.beginPath()
    for (let r = view.getUint8(o++); r > 0; r--) { path(); ctx.closePath() }
    ctx.fill('evenodd') // les îles restent des trous
    ctx.stroke()
  }
  // on ne garde qu'un octet par point, adouci (deux passes de flou 1-2-1 par axe) : le seuil du shader y dessine un bord lisse
  const rgba = ctx.getImageData(0, 0, n, n).data
  for (let q = 0; q < a.length; q++) a[q] = rgba[q * 4]
  for (let pass = 0; pass < 2; pass++) for (const step of [1, n]) {
    for (let q = step; q < a.length - step; q++) b[q] = (a[q - step] + 2 * a[q] + a[q + step]) >> 2
    ;[a, b] = [b, a]
  }
}
const pen = (n) => new OffscreenCanvas(n, n).getContext('2d', { willReadFrequently: true })

// Le dessin d'ensemble : tout le plateau, une fois, au premier allumage.
export function drawWater(bin) {
  src = index(bin)
  raster(pen(N), N, 0, 0, 1, tex.image.data, new Uint8Array(N * N))
  tex.needsUpdate = true
}

// Le dessin de près. `aim` : l'élément visé { x, z, r : son rayon, px : la taille d'un pixel sur le plateau une fois la caméra
// au plus près }, ou rien. `cam` : 0 tant que la caméra est à la distance de la vue Dedans, 1 arrivée au plus près.
// La fenêtre est taillée pour l'écran : les traits y gardent leur largeur en points, donc à peu près la même à l'écran quel
// que soit l'élément. Pour passer à un autre élément, le dessin de près s'efface d'abord, puis revient autour du nouveau.
const win = { x: 0, z: 0, size: 0, k: 0, ctx: null, draft: null }
export function aimWater(dt, aim, cam, still) {
  if (src && aim) {
    const size = Math.max(0.05, aim.px * NEAR_N * TEXEL_PX, aim.r * COVER)
    const gain = size < NO_GAIN // sinon le dessin d'ensemble est déjà aussi fin : rien à redessiner
    if (gain && win.size && Math.hypot(aim.x - win.x, aim.z - win.z) < win.size * 0.02) win.k = still ? 1 : Math.min(1, win.k + dt / 0.5)
    else if (win.size && win.k * cam > 0.01 && !still) win.k = Math.max(0, win.k - dt / 0.3)
    else if (gain) {
      win.ctx ??= pen(NEAR_N)
      win.draft ??= new Uint8Array(NEAR_N * NEAR_N)
      raster(win.ctx, NEAR_N, aim.x, aim.z, size, nearTex.image.data, win.draft)
      nearTex.needsUpdate = true
      nearWin.value.set(aim.x, aim.z, 1 / size)
      Object.assign(win, { x: aim.x, z: aim.z, size, k: still || cam <= 0.01 ? 1 : 0 }) // caméra encore loin : rien à faire monter
    } else win.size = win.k = 0
  }
  nearK.value = win.k * win.k * (3 - 2 * win.k) * cam
}
