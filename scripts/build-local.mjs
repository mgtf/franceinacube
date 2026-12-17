// Cartes locales d'outre-mer : pour chaque zone, l'île à sa vraie place avec ses fonds marins et les terres voisines.
// Source des fonds et du trait de côte : MNT bathymétriques de façade du Shom (les mailles sans mesure sont des terres).
// Les archives ne sont pas gardées dans le projet, seulement public/data/local-<zone>.bin (3 grilles N×N : ids, relief, profondeur).
// usage : node scripts/build-local.mjs antilles=ants.7z guyane=guy.7z reunion=reu.7z mayotte=may.7z   (puis npm run build:data)
//         node scripts/build-local.mjs --hi antilles=ants.7z …   → public/data/local-<zone>-hi.bin : la profondeur seule, en 512², servie en hi poly
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const root = new URL('..', import.meta.url)
const HI = process.argv.includes('--hi')
const N = HI ? 512 : 192, DEPTH_CAP = 6000, FOREIGN = 255
const ZONES = {
  // grow : nombre de mailles sur lesquelles une terre collée à un département lui est rattachée (le contour retrouvé est approximatif)
  antilles: { name: 'Petites Antilles', deps: ['971', '972'], grow: 3 },
  guyane: { name: 'Plateau des Guyanes', deps: ['973'], grow: 2 },
  reunion: { name: 'La Réunion', deps: ['974'], grow: 99 }, // aucune terre voisine dans l'emprise
  mayotte: { name: 'Mayotte', deps: ['976'], grow: 99 },
}
// projection UTM de chaque département dans GEOFLA : [fuseau, hémisphère sud]
const UTM = { 971: [20, false], 972: [20, false], 973: [22, false], 974: [40, true], 976: [38, true] }

const france = JSON.parse(await readFile(new URL('public/data/france.json', root), 'utf8'))
const altMax = france.grids.height.altMax
const geo = JSON.parse(await readFile(new URL('data/raw/departements/a-dep2021.json', root), 'utf8'))
const communes = JSON.parse(await readFile(new URL('data/raw/communes-centroides/p-com2021.json', root), 'utf8')).features
const movedByInsee = new Map(communes.map((c) => [c.properties.codgeo, c.geometry.coordinates]))

function utmToLonLat(E, Nn, zone, south) {
  const a = 6378137, e2 = 0.00669437999014, k0 = 0.9996, ep2 = e2 / (1 - e2)
  const x = E - 500000, y = south ? Nn - 10000000 : Nn
  const mu = y / k0 / (a * (1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256))
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2))
  const p = mu + ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) + ((21 * e1 ** 2) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) + ((151 * e1 ** 3) / 96) * Math.sin(6 * mu)
  const s = Math.sin(p), c = Math.cos(p), t = Math.tan(p)
  const N1 = a / Math.sqrt(1 - e2 * s * s), T = t * t, C = ep2 * c * c, R = (a * (1 - e2)) / (1 - e2 * s * s) ** 1.5, D = x / (N1 * k0)
  const lat = p - ((N1 * t) / R) * (D ** 2 / 2 - ((5 + 3 * T + 10 * C - 4 * C * C - 9 * ep2) * D ** 4) / 24 + ((61 + 90 * T + 298 * C + 45 * T * T - 252 * ep2 - 3 * C * C) * D ** 6) / 720)
  const lon = (D - ((1 + 2 * T + C) * D ** 3) / 6 + ((5 - 2 * C + 28 * T - 3 * C * C + 8 * ep2 + 24 * T * T) * D ** 5) / 120) / c
  return [(zone - 1) * 6 - 180 + 3 + (lon * 180) / Math.PI, (lat * 180) / Math.PI]
}

// Communes d'outre-mer : vraie position (GEOFLA, UTM) et altitude moyenne.
const truePts = {} // dep → [{ lon, lat, alt, moved }]
const dbfDir = new URL('data/raw/altitude/files/', root)
for (const f of (await readdir(dbfDir)).filter((n) => /_D97\d_.*\.dbf$/.test(n))) {
  const dep = f.match(/_D(97\d)_/)[1]
  const b = await readFile(new URL(f, dbfDir))
  const count = b.readUInt32LE(4), headLen = b.readUInt16LE(8), recLen = b.readUInt16LE(10)
  const fields = {}
  for (let o = 32, pos = 1; b[o] !== 0x0d; o += 32) { fields[b.toString('latin1', o, o + 11).replace(/\0.*$/, '')] = [pos, b[o + 16]]; pos += b[o + 16] }
  const read = (rec, name) => b.toString('latin1', rec + fields[name][0], rec + fields[name][0] + fields[name][1]).trim()
  truePts[dep] = []
  for (let i = 0; i < count; i++) {
    const rec = headLen + i * recLen
    const [lon, lat] = utmToLonLat(Number(read(rec, 'X_CENTROID')), Number(read(rec, 'Y_CENTROID')), ...UTM[dep])
    truePts[dep].push({ lon, lat, alt: Math.max(0, Number(read(rec, 'Z_MOYEN')) || 0), moved: movedByInsee.get(read(rec, 'INSEE_COM').padStart(5, '0')) })
  }
}

// Le fond de carte a déplacé et redimensionné chaque DROM : on retrouve la transformation (affine) vraie position → position déplacée.
function fitAffine(pts) {
  const rows = pts.filter((p) => p.moved)
  const solve = (k) => { // moindres carrés : moved[k] = a·lon + b·lat + c
    let sxx = 0, sxy = 0, sx = 0, syy = 0, sy = 0, n = 0, bx = 0, by = 0, b1 = 0
    const mx = rows.reduce((s, p) => s + p.lon, 0) / rows.length, my = rows.reduce((s, p) => s + p.lat, 0) / rows.length
    for (const p of rows) { const x = p.lon - mx, y = p.lat - my, v = p.moved[k]; sxx += x * x; sxy += x * y; syy += y * y; sx += x; sy += y; n++; bx += x * v; by += y * v; b1 += v }
    const det = sxx * syy - sxy * sxy
    const a = (bx * syy - by * sxy) / det, bb = (by * sxx - bx * sxy) / det
    return [a, bb, b1 / n - a * mx - bb * my]
  }
  const X = solve(0), Y = solve(1)
  return (lon, lat) => [X[0] * lon + X[1] * lat + X[2], Y[0] * lon + Y[1] * lat + Y[2]]
}
const inRing = (x, y, r) => {
  let inside = false
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

const meta = { zones: {}, depZone: {} }
for (const arg of process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
  const [key, archive] = arg.split('=')
  const zone = ZONES[key]
  const tar = spawn('bsdtar', ['-xOf', archive, '*.asc'])
  const lines = createInterface({ input: tar.stdout, crlfDelay: Infinity })
  const head = {}
  const sum = new Float64Array(N * N), sea = new Uint32Array(N * N), land = new Uint32Array(N * N)
  let row = 0, toScene = null
  for await (const line of lines) {
    if (!toScene && /^[a-z]/i.test(line)) {
      const [k, v] = line.trim().split(/\s+/)
      head[k.toLowerCase()] = Number(v)
      if (Object.keys(head).length === 6) { // carré centré sur l'emprise du Shom, nord en haut
        const lon0 = head.xllcorner + (head.ncols * head.cellsize) / 2, lat0 = head.yllcorner + (head.nrows * head.cellsize) / 2
        const kz = Math.cos((lat0 * Math.PI) / 180), side = Math.max(head.ncols * head.cellsize * kz, head.nrows * head.cellsize)
        toScene = (lon, lat) => [((lon - lon0) * kz) / side, -(lat - lat0) / side]
        toScene.inv = (x, z) => [lon0 + (x * side) / kz, lat0 - z * side]
        toScene.km = side * 111.2
      }
      continue
    }
    const lat = head.yllcorner + (head.nrows - row - 0.5) * head.cellsize
    row++
    if (row % 2) continue
    const vals = line.trim().split(/\s+/)
    for (let c = 0; c < vals.length; c += 2) {
      const [x, z] = toScene(head.xllcorner + (c + 0.5) * head.cellsize, lat)
      const i = Math.floor((x + 0.5) * N), j = Math.floor((z + 0.5) * N)
      if (i < 0 || j < 0 || i >= N || j >= N) continue
      const v = Number(vals[c])
      if (v === head.nodata_value || v >= 0) land[j * N + i]++
      else { sea[j * N + i]++; sum[j * N + i] += Math.min(-v, DEPTH_CAP) }
    }
  }

  // ids : département français (index + 1), terre voisine (FOREIGN), mer (0)
  const ids = new Uint8Array(N * N), centers = {}
  const frenchTests = zone.deps.map((code) => {
    const index = france.deps.findIndex((d) => d.code === code)
    const f = geo.features[index]
    const rings = (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates).map((p) => p[0])
    return { code, index, rings, toMoved: fitAffine(truePts[code]) }
  })
  const acc = {}
  for (let q = 0; q < N * N; q++) {
    const i = q % N, j = Math.floor(q / N), x = (i + 0.5) / N - 0.5, z = (j + 0.5) / N - 0.5
    const [lon, lat] = toScene.inv(x, z)
    const fr = frenchTests.find((t) => { const [mx, my] = t.toMoved(lon, lat); return t.rings.some((r) => inRing(mx, my, r)) })
    const isLand = land[q] + sea[q] === 0 ? !!fr : land[q] >= sea[q] // le trait de côte est celui du Shom
    if (isLand) ids[q] = fr ? fr.index + 1 : FOREIGN
  }
  for (let pass = 0; pass < zone.grow; pass++) {
    const next = ids.slice()
    let changed = 0
    for (let q = 0; q < N * N; q++) {
      if (ids[q] !== FOREIGN) continue
      const i = q % N, j = Math.floor(q / N)
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const v = ids[(j + dj) * N + i + di]
        if (v && v !== FOREIGN) { next[q] = v; changed++; break }
      }
    }
    ids.set(next)
    if (!changed) break
  }
  for (let q = 0; q < N * N; q++) {
    if (!ids[q] || ids[q] === FOREIGN) continue
    const code = france.deps[ids[q] - 1].code, a = (acc[code] ??= [0, 0, 0])
    a[0] += (q % N + 0.5) / N - 0.5; a[1] += (Math.floor(q / N) + 0.5) / N - 0.5; a[2]++
  }
  for (const [code, a] of Object.entries(acc)) centers[code] = [Math.round((a[0] / a[2]) * 1e4) / 1e4, Math.round((a[1] / a[2]) * 1e4) / 1e4]

  const diffuse = (grid, wanted, drift = 0) => { // comble les mailles voulues encore vides (-1) depuis leurs voisines
    for (let pass = 0; pass < 400; pass++) {
      const next = grid.slice()
      let holes = 0
      for (let q = 0; q < grid.length; q++) {
        if (grid[q] >= 0 || !wanted(q)) continue
        const i = q % N, j = Math.floor(q / N)
        let s2 = 0, n = 0
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const a = i + di, b = j + dj
          if (a < 0 || b < 0 || a >= N || b >= N) continue
          const v = grid[b * N + a]
          if (v >= 0 && wanted(b * N + a)) { s2 += v; n++ }
        }
        if (n) next[q] = s2 / n + drift
        else holes++
      }
      grid.set(next)
      if (!holes) break
    }
    return grid
  }
  // relief : altitude moyenne des communes françaises ; les terres voisines n'ont pas de relief dans nos données (plates)
  const alt = new Float32Array(N * N).fill(-1), aS = new Float32Array(N * N), aC = new Uint16Array(N * N)
  for (const code of zone.deps) for (const p of truePts[code]) {
    const [x, z] = toScene(p.lon, p.lat), i = Math.floor((x + 0.5) * N), j = Math.floor((z + 0.5) * N)
    if (i >= 0 && j >= 0 && i < N && j < N) { aS[j * N + i] += p.alt; aC[j * N + i]++ }
  }
  const french = (q) => ids[q] && ids[q] !== FOREIGN
  for (let q = 0; q < N * N; q++) if (french(q) && aC[q]) alt[q] = aS[q] / aC[q]
  diffuse(alt, french)
  const height = Uint8Array.from(alt, (v, q) => (french(q) ? Math.max(1, Math.round((Math.max(v, 0) / altMax) * 255)) : ids[q] === FOREIGN ? 4 : 0))
  // profondeur : moyenne mesurée, sinon extrapolée en se creusant vers le large
  const dep = new Float32Array(N * N).fill(-1)
  for (let q = 0; q < N * N; q++) if (ids[q]) dep[q] = 0; else if (sea[q]) dep[q] = sum[q] / sea[q]
  diffuse(dep, () => true, 60)
  const depth = Uint8Array.from(dep, (v) => Math.round(Math.sqrt(Math.min(Math.max(v, 0), 3000) / 3000) * 255)) // même échelle que la métropole

  if (HI) { // seulement les fonds : le terrain et les centres restent ceux de la grille de base
    const file = `local-${key}-hi.bin`
    await writeFile(new URL(`public/data/${file}`, root), depth)
    meta.zones[key] = { hi: { file, n: N } }
    console.log(`${key} : fonds détaillés ${N}², ${depth.length / 1024} Ko`)
    continue
  }
  const file = `local-${key}.bin`
  await writeFile(new URL(`public/data/${file}`, root), Buffer.concat([ids, height, depth]))
  meta.zones[key] = { name: zone.name, file, n: N, km: Math.round(toScene.km), centers }
  for (const code of zone.deps) meta.depZone[code] = key
  const count = (f) => ids.reduce((n, v) => n + (f(v) ? 1 : 0), 0)
  console.log(`${key} : ${Math.round(toScene.km)} km de côté · terre française ${count((v) => v && v !== FOREIGN)} mailles · terres voisines ${count((v) => v === FOREIGN)} · centres ${JSON.stringify(centers)}`)
}
const prev = await readFile(new URL('public/data/local.json', root), 'utf8').then(JSON.parse, () => ({ zones: {}, depZone: {} }))
const zones = { ...prev.zones }
for (const [key, z] of Object.entries(meta.zones)) zones[key] = { ...prev.zones[key], ...z } // une passe garde ce que l'autre a écrit
await writeFile(new URL('public/data/local.json', root), JSON.stringify({ zones, depZone: { ...prev.depZone, ...meta.depZone } }))
