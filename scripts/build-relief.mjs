// Relief détaillé pour la vue Dedans (IGN, BD ALTI® 75 m) → public/data/height-hi.bin (grille H_N×H_N, 1 octet).
// L'archive (184 Mo, 162 dalles .asc en Lambert 93) n'est PAS gardée dans le projet : seul le fichier produit l'est.
// usage : node scripts/build-relief.mjs bdaltiv2-2-0-75m-asc-lamb93-ign69-france.7z   (puis npm run build:data)
import { readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const root = new URL('..', import.meta.url)
const H_N = 1024, CAP = 4810 // ~1,3 km par maille ; au-dessus du mont Blanc, rien
const STEP = 2 // un point sur deux (150 m) : une vingtaine de mesures par maille, assez pour une moyenne
const france = JSON.parse(await readFile(new URL('public/data/france.json', root), 'utf8'))
const { k, scale, cx, cy } = france.proj
const ids = await readFile(new URL('public/data/depid.bin', root))
const ID_N = france.grids.ids.n
const low = await readFile(new URL(`public/data/${france.grids.height.file}`, root))
const L_N = france.grids.height.n, altMax = france.grids.height.altMax

// Lambert 93 → longitude, latitude (ellipsoïde GRS80)
const N = 0.725607765053267, C = 11754255.4261, XS = 700000, YS = 12655612.0499, LON0 = 3, E = 0.0818191910428158
function toLonLat(x, y) {
  const dx = x - XS, dy = y - YS
  const R = Math.hypot(dx, dy), gamma = Math.atan(dx / -dy)
  const L = -Math.log(R / C) / N
  let phi = 2 * Math.atan(Math.exp(L)) - Math.PI / 2
  for (let it = 0; it < 6; it++) {
    const s = E * Math.sin(phi)
    phi = 2 * Math.atan(Math.pow((1 + s) / (1 - s), E / 2) * Math.exp(L)) - Math.PI / 2
  }
  return [LON0 + (gamma / N) * (180 / Math.PI), (phi * 180) / Math.PI]
}

const sum = new Float64Array(H_N * H_N), cnt = new Uint32Array(H_N * H_N)
let tiles = 0, used = 0
// on ne décompresse que les dalles .asc, en flux, l'une après l'autre
const tar = spawn('bsdtar', ['-xOf', process.argv[2], '*.asc'])
const lines = createInterface({ input: tar.stdout, crlfDelay: Infinity })
let head = {}, row = 0
for await (const line of lines) {
  if (/^[a-z]/i.test(line)) { // en-tête d'une nouvelle dalle
    if (line.startsWith('ncols')) { head = {}; row = 0; tiles++ }
    const [key, v] = line.trim().split(/\s+/)
    head[key.toLowerCase()] = Number(v)
    continue
  }
  const r = row++
  if (r % STEP) continue
  const y = head.yllcorner + (head.nrows - r - 0.5) * head.cellsize
  const vals = line.trim().split(/\s+/)
  for (let c = 0; c < vals.length; c += STEP) {
    const v = Number(vals[c])
    if (v === head.nodata_value || !Number.isFinite(v)) continue
    const [lon, lat] = toLonLat(head.xllcorner + (c + 0.5) * head.cellsize, y)
    const i = Math.floor(((lon * k - cx) * scale + 0.5) * H_N), j = Math.floor((-(lat - cy) * scale + 0.5) * H_N)
    if (i < 0 || j < 0 || i >= H_N || j >= H_N) continue
    sum[j * H_N + i] += Math.max(0, v); cnt[j * H_N + i]++; used++
  }
}
console.log(`${tiles} dalles, ${used} mesures utilisées`)

// Terre de France : la moyenne des mesures de la maille. Sans mesure (îles d'outre-mer, qui ne sont pas à leur vraie place,
// bords de côte) : l'altitude de la grille de base, pour que les deux se raccordent. Mer : 0.
const lowAt = (x, z) => { // altitude en mètres de la grille de base, bilinéaire
  const fx = Math.min(L_N - 1.001, Math.max(0, (x + 0.5) * L_N - 0.5)), fz = Math.min(L_N - 1.001, Math.max(0, (z + 0.5) * L_N - 0.5))
  const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j
  const h = (a, b) => low[b * L_N + a]
  return ((h(i, j) * (1 - u) * (1 - v) + h(i + 1, j) * u * (1 - v) + h(i, j + 1) * (1 - u) * v + h(i + 1, j + 1) * u * v) / 255) * altMax
}
const out = new Uint8Array(H_N * H_N)
let measured = 0, filled = 0, top = 0
for (let q = 0; q < out.length; q++) {
  const x = ((q % H_N) + 0.5) / H_N - 0.5, z = (Math.floor(q / H_N) + 0.5) / H_N - 0.5
  const id = ids[Math.floor((z + 0.5) * ID_N) * ID_N + Math.floor((x + 0.5) * ID_N)]
  if (!id) continue
  let alt
  const metro = france.deps[id - 1]?.code.length === 2 // métropole et Corse ; pas l'outre-mer ni une terre voisine
  if (cnt[q] && metro) { alt = sum[q] / cnt[q]; measured++ }
  else { alt = lowAt(x, z); filled++ }
  top = Math.max(top, alt)
  out[q] = Math.round(Math.sqrt(Math.min(alt, CAP) / CAP) * 255) // racine : les plaines gardent des nuances
}
await writeFile(new URL('public/data/height-hi.bin', root), out)
await writeFile(new URL('public/data/height-hi.json', root), JSON.stringify({ file: 'height-hi.bin', n: H_N, capMeters: CAP, scale: 'sqrt' }))
console.log(`height-hi.bin : grille ${H_N}², ${measured} mailles mesurées, ${filled} reprises de la grille de base, point le plus haut ${Math.round(top)} m, ${out.length / 1024} Ko`)
