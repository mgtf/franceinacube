import * as THREE from 'three/webgpu'
import { float, screenUV, texture, uniform } from 'three/tsl'

export const BLOCK_H = 0.33 // hauteur du bloc plein au fond du cube
export const MAP_Y = -0.5 + BLOCK_H // altitude de la carte
// surface de la mer, au-dessus de la carte ; le relief s'écrase autour d'elle : la terre reste toujours hors de l'eau
export const SEA_LEVEL = 0.004

// Altitude réelle (vue Près) : `trueK` va de 0 (relief amplifié) à 1 (altitudes à l'échelle du plan, à peine exagérées).
// `reliefU` = l'étirement vertical du moment (voir main.js) : les hauteurs vraies sont données en coordonnées de la scène.
export const trueK = uniform(0), reliefU = uniform(1)
// directions des deux lumières principales, vues de la maquette : la verrière et le projecteur chaud (voir lights.js)
export const SUN_DIR = new THREE.Vector3(0.9, 3.4, 0.7).normalize(), KEY_DIR = new THREE.Vector3(1.5, 1.99, 1.15).normalize()
// reflet du relief dans l'eau (hi poly) : une image de la taille de l'écran, noire tant que la chaîne complète ne la dessine pas
const black = new THREE.DataTexture(new Uint8Array(4), 1, 1)
black.needsUpdate = true
export const seaMirror = texture(black, screenUV)
const TRUE_LIFT = 0.00025 // la terre la plus basse, posée juste au-dessus de l'eau
const TRUE_EXAG = 5 // de près, une légère exagération garde le relief lisible
// hauteur locale (avant l'étirement) qui place l'altitude normalisée `alt` à sa vraie hauteur ; `scale` = unités de scène par altitude 1
export const trueHeight = (alt, scale) => float(SEA_LEVEL).add(float(TRUE_LIFT).add(alt.mul(scale * TRUE_EXAG)).div(reliefU))
export const trueHeightJs = (alt, scale, relief) => SEA_LEVEL + (TRUE_LIFT + alt * scale * TRUE_EXAG) / relief

// Bitmap 8×8 généré en code : seul "asset" de la scène. Sert de grain, de tirage par cellule et de stries.
function makeBitmap(filter) {
  const data = new Uint8Array(8 * 8 * 4)
  let s = 20261217
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)
  for (let i = 0; i < 64; i++) {
    data[i * 4] = 10 + rnd() * 245
    data[i * 4 + 1] = 10 + rnd() * 245
    data[i * 4 + 2] = 10 + rnd() * 245
    data[i * 4 + 3] = 255
  }
  const t = new THREE.DataTexture(data, 8, 8, THREE.RGBAFormat)
  t.wrapS = t.wrapT = THREE.RepeatWrapping
  t.magFilter = t.minFilter = filter
  t.needsUpdate = true
  return t
}
export const bitmap = makeBitmap(THREE.NearestFilter) // pixels francs
export const bitmapSoft = makeBitmap(THREE.LinearFilter) // mêmes pixels, lissés (faisceaux)
