// Relief des pays voisins → public/data/neighbors.bin (+ neighbors.json). À lancer à la main : npm run neighbors
// Source : « Fond de plan relief et surfaces en eau - Europe » (DataGrandEst, data.gouv.fr), une image du relief colorisé par
// altitude, d'après EU-DEM. Ce n'est pas une altitude chiffrée : on la retrouve à partir de la teinte, en calant la
// correspondance teinte → altitude sur la France, où l'altitude est connue (height.bin). Le résultat est une estimation.
import { readFile, writeFile } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'

const root = new URL('..', import.meta.url)
const france = JSON.parse(await readFile(new URL('public/data/france.json', root), 'utf8'))
const { k, scale, cx, cy } = france.proj
const ids = await readFile(new URL(`public/data/${france.grids.ids.file}`, root)), ID_N = france.grids.ids.n
const height = await readFile(new URL(`public/data/${france.grids.height.file}`, root)), H_N = france.grids.height.n

const N = 160, HALF = 0.85 // grille de 160×160 sur un carré de 1,7 : la France et environ 500 km autour
const ALT_MAX = 4000 // mètres pour la valeur 255
const SOUTH = 40 // la couche ne couvre pas le sud du 40e parallèle
const lonOf = (x) => (x / scale + cx) / k, latOf = (z) => cy - z / scale
const west = lonOf(-HALF), east = lonOf(HALF), north = latOf(-HALF), south = Math.max(SOUTH, latOf(HALF))
const W = N * 3, H = Math.round((W * (north - south)) / (latOf(-HALF) - latOf(HALF)))
const url = `https://www.datagrandest.fr/geoserver/ref/wms?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=REF_EUDEM30_COL_2013_TIFLZW_ETRS80&STYLES=&SRS=EPSG:4326&BBOX=${west},${south},${east},${north}&WIDTH=${W}&HEIGHT=${H}&FORMAT=image/png`
const res = await fetch(url)
if (!res.ok || !res.headers.get('content-type')?.includes('png')) throw new Error(`réponse inattendue du serveur de cartes : ${res.status} ${res.headers.get('content-type')}`)
const img = decodePng(Buffer.from(await res.arrayBuffer()))

// Décodeur PNG minimal (8 bits, RVB ou RVBA, non entrelacé) : pas de dépendance pour une seule image.
function decodePng(buf) {
  let at = 8, w = 0, h = 0, type = 0
  const idat = []
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), name = buf.toString('latin1', at + 4, at + 8), body = buf.subarray(at + 8, at + 8 + len)
    if (name === 'IHDR') { w = body.readUInt32BE(0); h = body.readUInt32BE(4); type = body[9]; if (body[8] !== 8 || ![2, 6].includes(type) || body[12]) throw new Error('format PNG non prévu') }
    if (name === 'IDAT') idat.push(body)
    at += 12 + len
  }
  const bpp = type === 6 ? 4 : 3, raw = inflateSync(Buffer.concat(idat)), row = w * bpp, px = Buffer.alloc(h * row)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (row + 1)], src = y * (row + 1) + 1, dst = y * row
    for (let i = 0; i < row; i++) {
      const a = i >= bpp ? px[dst + i - bpp] : 0, b = y ? px[dst - row + i] : 0, c = y && i >= bpp ? px[dst - row + i - bpp] : 0
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
      px[dst + i] = (raw[src + i] + (f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0)) & 255
    }
  }
  return { w, h, bpp, px }
}

const metro = france.deps.map((d) => d.code.length === 2) // l'outre-mer est déplacé sur la carte : pas à sa vraie place
const franceAt = (x, z) => { // index de département métropolitain + 1, ou 0
  const i = Math.floor((x + 0.5) * ID_N), j = Math.floor((z + 0.5) * ID_N)
  const id = i < 0 || j < 0 || i >= ID_N || j >= ID_N ? 0 : ids[j * ID_N + i]
  return id && metro[id - 1] ? id : 0
}
const pixelAt = (x, z) => { // couleur de l'image en un point de la scène, ou null hors couverture
  const u = Math.floor(((lonOf(x) - west) / (east - west)) * img.w), v = Math.floor(((north - latOf(z)) / (north - south)) * img.h)
  if (u < 0 || v < 0 || u >= img.w || v >= img.h) return null
  const o = (v * img.w + u) * img.bpp
  return [img.px[o], img.px[o + 1], img.px[o + 2]]
}
const isWater = ([r, g, b]) => b > r + 12 && b > g
const isBlank = ([r, g, b]) => r > 248 && g > 248 && b > 248

// Calage : sur la France, chaque teinte (5 bits par canal) reçoit la moyenne des altitudes connues qui la portent.
const sum = new Map(), key = ([r, g, b]) => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
for (let j = 0; j < H_N; j++) for (let i = 0; i < H_N; i++) {
  const x = (i + 0.5) / H_N - 0.5, z = (j + 0.5) / H_N - 0.5, c = pixelAt(x, z)
  if (!franceAt(x, z) || !c || isWater(c) || isBlank(c)) continue
  const m = (height[j * H_N + i] / 255) * france.grids.height.altMax, s = sum.get(key(c)) ?? [0, 0, c]
  s[0] += m; s[1]++
  sum.set(key(c), s)
}
const table = [...sum.values()].filter((s) => s[1] >= 3).map((s) => ({ c: s[2], m: s[0] / s[1] }))
const cache = new Map()
const metres = (c) => { // teinte connue la plus proche
  const kk = key(c)
  if (!cache.has(kk)) { let best = 0, bd = 1e9; for (const t of table) { const d = (t.c[0] - c[0]) ** 2 + (t.c[1] - c[1]) ** 2 + (t.c[2] - c[2]) ** 2; if (d < bd) { bd = d; best = t.m } } cache.set(kk, best) }
  return cache.get(kk)
}

// Grille : altitude moyenne de chaque case hors de France (9 points par case), -1 = mer, France ou hors couverture.
const alt = new Float32Array(N * N).fill(-1)
const inside = new Float32Array(N * N).fill(-1) // même mesure pour les cases dont le centre est en France
const cell = (2 * HALF) / N
for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
  let land = 0, total = 0
  for (let b = 0; b < 3; b++) for (let a = 0; a < 3; a++) {
    const x = -HALF + (i + (a + 0.5) / 3) * cell, z = -HALF + (j + (b + 0.5) / 3) * cell, c = pixelAt(x, z)
    if (!c || isBlank(c) || isWater(c)) continue
    land++; total += metres(c)
  }
  const x = -HALF + (i + 0.5) * cell, z = -HALF + (j + 0.5) * cell
  if (land >= 5) (franceAt(x, z) ? inside : alt)[j * N + i] = total / land
}
// Le trait de côte de l'image et celui de la carte des départements ne se superposent pas exactement : le long des côtes
// françaises restent des miettes de « terre voisine » qui n'en sont pas. On ne garde que les vraies masses de terre.
{
  const seen = new Uint8Array(N * N)
  for (let start = 0; start < N * N; start++) {
    if (alt[start] < 0 || seen[start]) continue
    const group = [start]
    seen[start] = 1
    for (let q = 0; q < group.length; q++) {
      const c = group[q], i = c % N, j = (c - i) / N
      for (const [a, b] of [[i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]]) { const t = b * N + a; if (a >= 0 && b >= 0 && a < N && b < N && alt[t] >= 0 && !seen[t]) { seen[t] = 1; group.push(t) } }
    }
    if (group.length < 40) for (const c of group) alt[c] = -1
  }
}
// Cases à cheval sur une frontière terrestre : leur centre est en France, mais elles touchent une terre voisine.
// On leur garde une altitude, sinon le terrain de la France y plongerait comme sur une côte.
const pure = alt.slice()
for (let j = 1; j < N - 1; j++) for (let i = 1; i < N - 1; i++) {
  if (inside[j * N + i] < 0) continue
  let touch = false
  for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) if (pure[(j + b) * N + i + a] >= 0) touch = true
  if (touch) alt[j * N + i] = inside[j * N + i]
}
// un lissage : la teinte porte aussi un ombrage, qui fait du bruit
const out = new Uint8Array(N * N)
for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
  if (alt[j * N + i] < 0) continue
  let s = 0, n = 0
  for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const v = alt[(j + b) * N + i + a]; if (i + a >= 0 && j + b >= 0 && i + a < N && j + b < N && v >= 0) { s += v; n++ } }
  out[j * N + i] = Math.max(1, Math.min(255, Math.round((s / n / ALT_MAX) * 255)))
}
await writeFile(new URL('public/data/neighbors.bin', root), out)
await writeFile(new URL('public/data/neighbors.json', root), JSON.stringify({ file: 'neighbors.bin', n: N, half: HALF, altMax: ALT_MAX, estimated: true, source: 'Fond de plan relief et surfaces en eau - Europe (DataGrandEst, data.gouv.fr), d’après EU-DEM' }))
const filled = out.filter(Boolean)
// contrôle du calage : écart moyen entre l'altitude retrouvée et l'altitude connue, sur la France
let err = 0, cnt = 0
for (let j = 0; j < H_N; j += 2) for (let i = 0; i < H_N; i += 2) {
  const x = (i + 0.5) / H_N - 0.5, z = (j + 0.5) / H_N - 0.5, c = pixelAt(x, z)
  if (!franceAt(x, z) || !c || isWater(c) || isBlank(c)) continue
  err += Math.abs(metres(c) - (height[j * H_N + i] / 255) * france.grids.height.altMax); cnt++
}
console.log(`neighbors.bin : ${N}×${N}, ${filled.length} cases de terre voisine, altitude max ${Math.round((Math.max(...filled) / 255) * ALT_MAX)} m, ${Math.round(out.length / 1024)} Ko`)
console.log(`calage : ${table.length} teintes, écart moyen ${Math.round(err / cnt)} m sur ${cnt} points de France · image ${img.w}×${img.h}, ${west.toFixed(1)}..${east.toFixed(1)}°E, ${south.toFixed(1)}..${north.toFixed(1)}°N`)
