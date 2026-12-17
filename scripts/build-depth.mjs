// Profondeurs marines (Shom, MNT bathymétriques de façade HOMONIM, 100 m) → public/data/depth.bin (grille D_N×D_N, 1 octet).
// Les archives (plus de 500 Mo) ne sont PAS gardées dans le projet : seul le fichier produit l'est.
// usage : node scripts/build-depth.mjs archive1.7z [archive2.7z …]   (puis npm run build:data)
//         node scripts/build-depth.mjs --hi archive1.7z …   → public/data/depth-hi.bin, grille 512², servie en mode hi poly
import { readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const root = new URL('..', import.meta.url)
const HI = process.argv.includes('--hi')
const NAME = HI ? 'depth-hi' : 'depth'
const D_N = HI ? 512 : 192, DEPTH_CAP = 3000 // au-delà de 3 000 m, tout est « abysses »
const france = JSON.parse(await readFile(new URL('public/data/france.json', root), 'utf8'))
const { k, scale, cx, cy } = france.proj
const ids = await readFile(new URL('public/data/depid.bin', root))
const ID_N = france.grids.ids.n

const sum = new Float64Array(D_N * D_N), cnt = new Uint32Array(D_N * D_N)

async function readArchive(path) {
  // on ne décompresse que la grille texte .asc, en flux
  const tar = spawn('bsdtar', ['-xOf', path, '*.asc'])
  const lines = createInterface({ input: tar.stdout, crlfDelay: Infinity })
  const head = {}
  let row = 0, used = 0
  for await (const line of lines) {
    if (Object.keys(head).length < 6 && /^[a-z]/i.test(line)) {
      const [key, v] = line.trim().split(/\s+/)
      head[key.toLowerCase()] = Number(v)
      continue
    }
    const lat = head.yllcorner + (head.nrows - row - 0.5) * head.cellsize
    row++
    const z = (-(lat - cy) * scale), j = Math.floor((z + 0.5) * D_N)
    if (j < 0 || j >= D_N) continue
    const vals = line.trim().split(/\s+/)
    for (let c = 0; c < vals.length; c += HI ? 2 : 4) { // 1 valeur sur 4 (400 m) pour une maille de ~6 km, 1 sur 2 pour ~2 km
      const v = Number(vals[c])
      if (v === head.nodata_value || !(v < 0)) continue // ZNEG : profondeur négative ; ≥ 0 = terre
      const lon = head.xllcorner + (c + 0.5) * head.cellsize
      const i = Math.floor(((lon * k - cx) * scale + 0.5) * D_N)
      if (i < 0 || i >= D_N) continue
      sum[j * D_N + i] += Math.min(-v, DEPTH_CAP); cnt[j * D_N + i]++; used++
    }
  }
  console.log(`${path.split('/').pop()} : ${head.ncols}×${head.nrows}, ${used} mesures utilisées`)
}
for (const a of process.argv.slice(2).filter((a) => !a.startsWith('--'))) await readArchive(a)

// Moyenne par maille ; la terre vaut 0 ; les mailles de mer sans mesure (DROM, large des pays voisins) sont comblées depuis leurs voisines.
const isLand = (i, j) => ids[Math.floor(((j + 0.5) / D_N) * ID_N) * ID_N + Math.floor(((i + 0.5) / D_N) * ID_N)] !== 0
let depth = new Float32Array(D_N * D_N).fill(-1)
let measured = 0
for (let q = 0; q < depth.length; q++) {
  const i = q % D_N, j = Math.floor(q / D_N)
  if (isLand(i, j)) depth[q] = 0
  else if (cnt[q]) { depth[q] = sum[q] / cnt[q]; measured++ }
}
for (let pass = 0; pass < 400; pass++) {
  const next = depth.slice()
  let holes = 0
  for (let q = 0; q < depth.length; q++) {
    if (depth[q] >= 0) continue
    const i = q % D_N, j = Math.floor(q / D_N)
    let s = 0, n = 0
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const a = i + di, b = j + dj
      if (a < 0 || b < 0 || a >= D_N || b >= D_N) continue
      const v = depth[b * D_N + a]
      if (v >= 0) { s += v; n++ }
    }
    if (n) next[q] = s / n + 40 // en s'éloignant des mesures, la mer se creuse doucement
    else holes++
  }
  depth = next
  if (!holes) break
}
// Échelle en racine : le plateau continental (0–200 m) prend la moitié de la palette, les abysses le reste.
const out = Uint8Array.from(depth, (v) => Math.round(Math.sqrt(Math.min(Math.max(v, 0), DEPTH_CAP) / DEPTH_CAP) * 255))
await writeFile(new URL(`public/data/${NAME}.bin`, root), out)
await writeFile(new URL(`public/data/${NAME}.json`, root), JSON.stringify({ file: `${NAME}.bin`, n: D_N, capMeters: DEPTH_CAP, scale: 'sqrt' }))
console.log(`${NAME}.bin : grille ${D_N}², ${measured} mailles de mer mesurées, ${out.length / 1024} Ko`)
