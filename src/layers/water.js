import * as THREE from 'three/webgpu'
import { color, mix, smoothstep, texture, uniform, positionWorld } from 'three/tsl'

// Fleuves, rivières et lacs (BD Carthage) : pas de maillage. Les tracés du fichier sont dessinés une fois dans une texture
// d'un octet par point, que le terrain lit pour se colorer en eau : l'eau suit le relief à tous les niveaux de détail.
export const waterOn = uniform(0)

const N = 2048 // ~640 m par point sur le plateau ; le bord adouci reste net de près (lecture lissée puis seuil)
const WIDTH = [0, 2.7, 1.8, 1.15] // largeur du trait par classe de cours d'eau, en points : volontairement élargie, comme le relief
const tex = new THREE.DataTexture(new Uint8Array(N * N), N, N, THREE.RedFormat)
tex.magFilter = THREE.LinearFilter
tex.minFilter = THREE.LinearMipmapLinearFilter // vus de loin, les traits fins s'effacent d'eux-mêmes : seuls les fleuves restent
tex.generateMipmaps = true
tex.needsUpdate = true

// Couleur du sol → couleur avec l'eau, et rugosité (l'eau brille un peu). `ground` : la couleur du terrain à cet endroit.
export function waterOver(ground) {
  const w = texture(tex, positionWorld.xz.add(0.5)).r
  const wet = smoothstep(0.36, 0.54, w).mul(waterOn)
  const bank = smoothstep(0.1, 0.36, w).mul(waterOn) // une berge un peu plus sombre détache l'eau des terrains clairs
  return { color: mix(ground.mul(mix(1, 0.78, bank)), color(0x2c82ad), wet), roughness: mix(0.85, 0.3, wet), wet }
}

// `bin` : [nLignes u32][nLacs u32] · lignes : [classe u8][nPts u16][x u16, z u16]… · lacs : [nAnneaux u8]{[nPts u16][x, z]…}
export function drawWater(bin) {
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength), s = N / 65535
  const canvas = new OffscreenCanvas(N, N), ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, N, N)
  ctx.strokeStyle = ctx.fillStyle = '#fff'
  ctx.lineCap = ctx.lineJoin = 'round'
  let o = 8
  const path = () => { // un tracé : ses points, à la suite du chemin en cours
    const n = view.getUint16(o, true)
    o += 2
    for (let q = 0; q < n; q++, o += 4) ctx[q ? 'lineTo' : 'moveTo'](view.getUint16(o, true) * s, view.getUint16(o + 2, true) * s)
  }
  const byClass = [[], [], [], []] // un seul chemin par classe : un seul tracé du canevas par largeur
  for (let l = view.getUint32(0, true); l > 0; l--) {
    const c = view.getUint8(o)
    byClass[c].push(o + 1)
    o += 3 + view.getUint16(o + 1, true) * 4
  }
  const lakesAt = o
  for (let c = 1; c < byClass.length; c++) {
    ctx.beginPath()
    for (const at of byClass[c]) { o = at; path() }
    ctx.lineWidth = WIDTH[c]
    ctx.stroke()
  }
  o = lakesAt
  ctx.lineWidth = 1
  for (let l = view.getUint32(4, true); l > 0; l--) {
    ctx.beginPath()
    for (let r = view.getUint8(o++); r > 0; r--) { path(); ctx.closePath() }
    ctx.fill('evenodd') // les îles restent des trous
    ctx.stroke()
  }
  // on ne garde qu'un octet par point, adouci (deux passes de flou 1-2-1 par axe) : le seuil du shader y dessine un bord lisse
  const rgba = ctx.getImageData(0, 0, N, N).data
  let a = new Uint8Array(N * N), b = new Uint8Array(N * N)
  for (let q = 0; q < a.length; q++) a[q] = rgba[q * 4]
  for (let pass = 0; pass < 2; pass++) for (const step of [1, N]) {
    for (let q = step; q < a.length - step; q++) b[q] = (a[q - step] + 2 * a[q] + a[q + step]) >> 2
    ;[a, b] = [b, a]
  }
  tex.image.data.set(a)
  tex.needsUpdate = true
}
