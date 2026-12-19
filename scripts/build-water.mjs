// Fleuves, rivières et lacs (Sandre, BD Carthage® 2017, métropole) → public/data/water.bin : des tracés simplifiés, pas une image.
// Les archives (58 Mo et 6 Mo de shapefiles en Lambert 93) ne sont PAS gardées dans le projet : seul le fichier produit l'est.
// usage : node scripts/build-water.mjs CoursEau_FXX-shp.zip PlanEau_FXX-shp.zip   (puis npm run build:data)
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'

const root = new URL('..', import.meta.url)
const france = JSON.parse(await readFile(new URL('public/data/france.json', root), 'utf8'))
const { k, scale, cx, cy } = france.proj
const UNIT_M = 111200 / scale // mètres par unité de scène
const MAX_CLASS = 3 // classes de la BD Carthage : 1 = plus de 100 km, 2 = 50 à 100 km, 3 = 25 à 50 km ; au-delà, trop de petits ruisseaux
const LINE_TOL = [0, 220, 260, 320] // simplification des tracés, en mètres, par classe
const LAKE_MIN = 0.6e6, LAKE_TOL = 160 // lacs d'au moins 0,6 km² ; simplification de leur rive, en mètres

// Lambert 93 → longitude, latitude (ellipsoïde GRS80), puis plan de la scène
const N = 0.725607765053267, C = 11754255.4261, XS = 700000, YS = 12655612.0499, LON0 = 3, E = 0.0818191910428158
function toScene(x, y) {
  const dx = x - XS, dy = y - YS
  const R = Math.hypot(dx, dy), gamma = Math.atan(dx / -dy)
  const L = -Math.log(R / C) / N
  let phi = 2 * Math.atan(Math.exp(L)) - Math.PI / 2
  for (let it = 0; it < 6; it++) {
    const s = E * Math.sin(phi)
    phi = 2 * Math.atan(Math.pow((1 + s) / (1 - s), E / 2) * Math.exp(L)) - Math.PI / 2
  }
  const lon = LON0 + (gamma / N) * (180 / Math.PI), lat = (phi * 180) / Math.PI
  return [(lon * k - cx) * scale, -(lat - cy) * scale]
}

const inZip = (zip, ext) => execFileSync('unzip', ['-p', zip, `*.${ext}`], { maxBuffer: 1 << 30 })
function dbfColumn(b, name) { // une colonne d'un .dbf, dans l'ordre des enregistrements
  const n = b.readUInt32LE(4), hl = b.readUInt16LE(8), rl = b.readUInt16LE(10)
  let off = 1, len = 0
  for (let o = 32; b[o] !== 0x0d; o += 32) {
    const f = b.toString('latin1', o, o + 11).replace(/\0.*$/, '')
    if (f === name) { len = b[o + 16]; break }
    off += b[o + 16]
  }
  if (!len) throw new Error(`champ ${name} absent`)
  return Array.from({ length: n }, (_, i) => b.toString('utf8', hl + i * rl + off, hl + i * rl + off + len).trim())
}
// Shapefile de lignes ou de polygones : pour chaque enregistrement gardé, ses parties (tableaux de points Lambert 93)
function* shapes(b, keep) {
  for (let o = 100, i = 0; o < b.length; i++) {
    const len = b.readUInt32BE(o + 4) * 2, rec = o + 8
    o = rec + len
    const type = b.readUInt32LE(rec)
    if (!keep(i) || ![3, 5, 13, 15, 23, 25].includes(type)) continue
    const nParts = b.readUInt32LE(rec + 36), nPts = b.readUInt32LE(rec + 40), pts = rec + 44 + nParts * 4
    const parts = []
    for (let p = 0; p < nParts; p++) {
      const from = b.readUInt32LE(rec + 44 + p * 4), to = p + 1 < nParts ? b.readUInt32LE(rec + 48 + p * 4) : nPts
      const part = []
      for (let q = from; q < to; q++) part.push([b.readDoubleLE(pts + q * 16), b.readDoubleLE(pts + q * 16 + 8)])
      parts.push(part)
    }
    yield { i, parts }
  }
}
// Douglas-Peucker, sans récursion (certains tracés ont des dizaines de milliers de points)
function simplify(pts, tol) {
  const keep = new Uint8Array(pts.length), stack = [[0, pts.length - 1]]
  keep[0] = keep[pts.length - 1] = 1
  while (stack.length) {
    const [a, b] = stack.pop()
    const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy
    let far = -1, dMax = tol * tol
    for (let q = a + 1; q < b; q++) {
      const t = l2 ? Math.min(1, Math.max(0, ((pts[q][0] - ax) * dx + (pts[q][1] - ay) * dy) / l2)) : 0
      const d = (pts[q][0] - ax - dx * t) ** 2 + (pts[q][1] - ay - dy * t) ** 2
      if (d > dMax) { dMax = d; far = q }
    }
    if (far > 0) { keep[far] = 1; stack.push([a, far], [far, b]) }
  }
  return pts.filter((_, q) => keep[q])
}
const quant = (v) => Math.min(65535, Math.max(0, Math.round((v + 0.5) * 65535))) // le plateau sur 16 bits : 20 m par pas
const toPlate = (pts) => {
  const out = []
  for (const [x, y] of pts) {
    const [sx, sz] = toScene(x, y), q = [quant(sx), quant(sz)]
    if (!out.length || out.at(-1)[0] !== q[0] || out.at(-1)[1] !== q[1]) out.push(q)
  }
  return out
}

// ---------- cours d'eau ----------
const [coursZip, plansZip] = process.argv.slice(2)
const classes = dbfColumn(inZip(coursZip, 'dbf'), 'Classe').map(Number)
const lines = [], perClass = [0, 0, 0, 0], km = [0, 0, 0, 0]
for (const { i, parts } of shapes(inZip(coursZip, 'shp'), (i) => classes[i] >= 1 && classes[i] <= MAX_CLASS)) {
  const c = classes[i]
  perClass[c]++
  for (const part of parts) {
    for (let q = 1; q < part.length; q++) km[c] += Math.hypot(part[q][0] - part[q - 1][0], part[q][1] - part[q - 1][1]) / 1000
    const pts = toPlate(simplify(part, LINE_TOL[c]))
    if (pts.length >= 2) lines.push({ c, pts })
  }
}

// ---------- plans d'eau ----------
const ringArea = (r) => { let a = 0; for (let q = 0; q < r.length; q++) { const [x0, y0] = r[q], [x1, y1] = r[(q + 1) % r.length]; a += x0 * y1 - x1 * y0 } return a / 2 }
const lakes = []
let lakeKm2 = 0, seen = 0
for (const { parts } of shapes(inZip(plansZip, 'shp'), () => true)) {
  seen++
  const area = Math.abs(parts.reduce((s, r) => s + ringArea(r), 0)) // les trous tournent dans l'autre sens : ils se retranchent
  if (area < LAKE_MIN) continue
  // les îles trop petites pour se voir sont oubliées
  const rings = parts.filter((r, q) => q === 0 || Math.abs(ringArea(r)) > LAKE_MIN / 4).map((r) => toPlate(simplify(r, LAKE_TOL))).filter((r) => r.length >= 4)
  if (rings.length) { lakes.push(rings); lakeKm2 += area / 1e6 }
}

// ---------- fichier : [nLignes u32][nLacs u32] · lignes : [classe u8][nPts u16][x u16, z u16]… · lacs : [nAnneaux u8]{[nPts u16][x, z]…} ----------
const size = 8 + lines.reduce((s, l) => s + 3 + l.pts.length * 4, 0) + lakes.reduce((s, rings) => s + 1 + rings.reduce((t, r) => t + 2 + r.length * 4, 0), 0)
const out = Buffer.alloc(size)
let o = 0
const u8 = (v) => { out.writeUInt8(v, o); o += 1 }, u16 = (v) => { out.writeUInt16LE(v, o); o += 2 }, u32 = (v) => { out.writeUInt32LE(v, o); o += 4 }
const points = (pts) => { u16(pts.length); for (const [x, z] of pts) { u16(x); u16(z) } }
u32(lines.length); u32(lakes.length)
for (const l of lines) { u8(l.c); points(l.pts) }
for (const rings of lakes) { u8(rings.length); rings.forEach(points) }
await writeFile(new URL('public/data/water.bin', root), out)
const rivers = perClass.reduce((a, b) => a + b, 0)
await writeFile(new URL('public/data/water.json', root), JSON.stringify({ file: 'water.bin', rivers, lakes: lakes.length }))
console.log(`cours d'eau : ${perClass.slice(1).map((n, q) => `classe ${q + 1} : ${n} (${Math.round(km[q + 1])} km)`).join(' · ')} → ${lines.length} tracés, ${lines.reduce((s, l) => s + l.pts.length, 0)} points`)
console.log(`plans d'eau : ${lakes.length} gardés sur ${seen} (${Math.round(lakeKm2)} km²), ${lakes.reduce((s, r) => s + r.reduce((t, x) => t + x.length, 0), 0)} points`)
console.log(`water.bin : ${(size / 1024).toFixed(0)} Ko · 1 unité = ${Math.round(UNIT_M / 1000)} km`)
