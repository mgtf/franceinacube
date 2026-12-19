import * as THREE from 'three/webgpu'

export const BLOCK_H = 0.33 // hauteur du bloc plein au fond du cube
export const MAP_Y = -0.5 + BLOCK_H // altitude de la carte
// surface de la mer, au-dessus de la carte ; le relief s'écrase autour d'elle : la terre reste toujours hors de l'eau
export const SEA_LEVEL = 0.004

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
