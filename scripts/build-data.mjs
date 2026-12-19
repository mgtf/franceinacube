// data/raw/* → public/data/france.json (un seul fichier compact pour la scène).
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'

const root = new URL('..', import.meta.url)
const raw = (id, file) => readFile(new URL(`data/raw/${id}/${file}`, root), 'utf8')
const datasets = JSON.parse(await readFile(new URL('datasets.json', root), 'utf8'))
const fileOf = (id) => datasets.find((d) => d.id === id).file

// ---------- utilitaires ----------
function parseCsv(text) {
  const rows = []
  let row = [], cell = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++ } else quoted = false }
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = '' }
    else if (ch !== '\r') cell += ch
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  const head = rows.shift()
  return rows.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])))
}

const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
  .replace(/\bSAINTE\b/g, 'STE').replace(/\bSAINT\b/g, 'ST').replace(/[^A-Z0-9]+/g, ' ').trim()
const r4 = (v) => Math.round(v * 1e4) / 1e4

// ---------- 1. fond de carte ----------
const geo = JSON.parse(await raw('departements', fileOf('departements')))
const K = Math.cos((46.5 * Math.PI) / 180)
const flat = ([lon, lat]) => [lon * K, lat]
let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
const feats = geo.features.map((f) => {
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates
  const rings = polys.map((p) => p[0].map(flat)) // anneau extérieur seulement
  for (const r of rings) for (const [x, y] of r) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y)
  }
  return { props: f.properties, rings }
})
const SPAN = 0.86 // part du carré unité occupée par la carte
const scale = SPAN / Math.max(maxX - minX, maxY - minY)
const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2
// repère scène : x = est, z = sud (nord vers -z)
const toScene = ([x, y]) => [(x - cx) * scale, -(y - cy) * scale]
// Outre-mer : le jeu de données rapproche déjà ces départements de la métropole, là où se trouve en réalité le nord de l'Espagne.
// On les pousse au large, dans le golfe de Gascogne, pour laisser les terres voisines à leur place. Centre visé de chacun :
const OFFSHORE = { 971: [-0.45, 0.0], 972: [-0.45, 0.075], 973: [-0.45, 0.15], 974: [-0.36, 0.04], 976: [-0.36, 0.115] }
const shiftOf = {}
for (const { props, rings } of feats) {
  const to = OFFSHORE[props.dep]
  if (!to) continue
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
  for (const r of rings) for (const q of r) { const [x, z] = toScene(q); x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z) }
  shiftOf[props.dep] = [to[0] - (x0 + x1) / 2, to[1] - (z0 + z1) / 2]
}
const place = (q, dep) => { const [x, z] = toScene(q), s = shiftOf[dep]; return s ? [x + s[0], z + s[1]] : [x, z] } // point d'un département → scène

// Carte des départements : grille ID_N×ID_N, 0 = mer, sinon index du département + 1. Rastérisée depuis les contours complets.
const ID_N = 512
const ids = new Uint8Array(ID_N * ID_N)
const cellOf = (v, n) => Math.floor((v + 0.5) * n)
feats.forEach(({ props, rings }, index) => {
  for (const ring of rings) {
    const r = ring.map((q) => place(q, props.dep))
    let z0 = Infinity, z1 = -Infinity
    for (const p of r) { z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]) }
    for (let j = Math.max(0, cellOf(z0, ID_N)); j <= Math.min(ID_N - 1, cellOf(z1, ID_N)); j++) {
      const z = (j + 0.5) / ID_N - 0.5, xs = []
      for (let a = 0, b = r.length - 1; a < r.length; b = a++) {
        const [xa, za] = r[a], [xb, zb] = r[b]
        if (za > z !== zb > z) xs.push(((xb - xa) * (z - za)) / (zb - za) + xa)
      }
      xs.sort((a, b) => a - b)
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (let i = Math.max(0, Math.ceil((xs[k] + 0.5) * ID_N - 0.5)); i <= Math.min(ID_N - 1, Math.floor((xs[k + 1] + 0.5) * ID_N - 0.5)); i++) ids[j * ID_N + i] = index + 1
      }
    }
  }
})
const idAt = (x, z) => {
  const i = cellOf(x, ID_N), j = cellOf(z, ID_N)
  return i < 0 || j < 0 || i >= ID_N || j >= ID_N ? 0 : ids[j * ID_N + i]
}
const sums = feats.map(() => [0, 0, 0])
for (let j = 0; j < ID_N; j++) for (let i = 0; i < ID_N; i++) {
  const id = ids[j * ID_N + i]
  if (id) { const s = sums[id - 1]; s[0] += (i + 0.5) / ID_N - 0.5; s[1] += (j + 0.5) / ID_N - 0.5; s[2]++ }
}
const deps = feats.map(({ props }, i) => ({
  code: props.dep, name: props.libgeo, reg: props.reg,
  c: [r4(sums[i][0] / sums[i][2]), r4(sums[i][1] / sums[i][2])], cells: sums[i][2],
}))

const regions = Object.fromEntries((await raw('regions', fileOf('regions'))).trim().split(/\r?\n/).slice(1).map((l) => l.split(';')))
for (const d of deps) d.regName = regions[d.reg] ?? `Région ${d.reg}`

// ---------- 2. indicateurs par département ----------
function indicator(id) {
  return raw(id, fileOf(id)).then((t) => {
    const by = {}, years = new Set()
    for (const r of parseCsv(t)) {
      const code = r.geocode_departement.padStart(2, '0')
      const year = r.date_mesure.slice(0, 4)
      if (r.valeur === '') continue
      years.add(year)
      ;(by[code] ??= {})[year] = Math.round(Number(r.valeur) * 10) / 10
    }
    return { by, years: [...years].sort() }
  })
}
const cars = await indicator('voitures')
const plans = await indicator('plans-mobilite')
let joinedCars = 0, joinedPlans = 0
for (const d of deps) {
  d.cars = cars.by[d.code] ?? null
  d.plans = plans.by[d.code] ?? null
  if (d.cars) joinedCars++
  if (d.plans) joinedPlans++
}

// ---------- 3. navires par port ----------
const ships = parseCsv(await raw('navires', fileOf('navires')))
const byPort = new Map()
for (const s of ships) {
  let q = s.quartier.trim()
  if (!q) continue
  const rif = q === 'Marseille (RIF)' // registre international : même port que Marseille
  if (rif) q = 'MARSEILLE'
  let p = byPort.get(q)
  if (!p) byPort.set(q, (p = { name: q, n: 0, rif: 0, lens: [], mat: {}, genre: {} }))
  p.n++
  if (rif) p.rif++
  const len = Number(s.longueur_hors_tout.replace(',', '.'))
  if (len > 0) p.lens.push(len)
  const m = s.materiau_coque || 'INCONNU'
  p.mat[m] = (p.mat[m] || 0) + 1
  const g = s.genre_navigation || 'Non renseigné'
  p.genre[g] = (p.genre[g] || 0) + 1
}

const communes = JSON.parse(await raw('communes-centroides', fileOf('communes-centroides'))).features
const noArticle = (k) => k.replace(/^(LES|LE|LA|L) /, '')
const portKey = (name) => noArticle(norm(name.replace(/\(.*?\)/g, '')))
const byName = new Map()
for (const c of communes) {
  const k = noArticle(norm(c.properties.libgeo))
  if (!byName.has(k)) byName.set(k, [])
  byName.get(k).push(c)
}
// Quartiers dont le nom n'est pas celui d'une commune : commune de rattachement (la position vient toujours des centroïdes).
const ALIAS = {
  'SAINT DENIS DE LA REUNION': { name: 'Saint-Denis', dep: '974' },
  "ILE D'OLERON": { name: "Le Château-d'Oléron", dep: '17' },
  MARENNES: { name: 'Marennes-Hiers-Brouage', dep: '17' }, // commune renommée ; un homonyme existe dans le Rhône
}
const onLand = (x, z) => idAt(x, z) !== 0
// distance au large : plus petit rayon où l'on trouve de l'eau autour du point
function nearestSea(x, z) {
  for (let rad = 0; rad < 0.2; rad += 0.004) {
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2
      const px = x + Math.cos(a) * rad, pz = z + Math.sin(a) * rad
      if (!onLand(px, pz)) return { rad, dir: rad ? [Math.cos(a), Math.sin(a)] : [0, 0], x: px, z: pz }
    }
  }
  return null
}
const pri = (s) => (s.exactName && s.sea.rad < 0.08 ? 1 : 0)
const rank = (c) => (/Pr.fecture|Capitale/.test(c.properties.STATUT) ? 0 : /Sous/.test(c.properties.STATUT) ? 1 : 2)

const ports = [], unplaced = []
for (const p of [...byPort.values()].sort((a, b) => b.n - a.n)) {
  const alias = ALIAS[p.name]
  const key = portKey(alias ? alias.name : p.name)
  const exact = (byName.get(key) ?? []).filter((c) => !alias || c.properties.dep === alias.dep)
  // aussi les communes dont le nom commence par celui du quartier (MARENNES → Marennes-Hiers-Brouage)
  const cands = [...exact]
  if (!alias) for (const [k, v] of byName) if (k.startsWith(key + ' ')) cands.push(...v)
  if (!cands.length) { unplaced.push(`${p.name} (${p.n})`); continue }
  // plusieurs homonymes : on garde la commune la plus proche de la mer, puis la plus importante
  const scored = cands.map((c) => {
    const [x, z] = place(flat(c.geometry.coordinates), c.properties.dep)
    return { c, x, z, sea: nearestSea(x, z), exactName: exact.includes(c) }
    }).filter((s) => s.sea)
    // un nom exact à moins de ~90 km de la mer l'emporte (BORDEAUX, ROUEN) ; sinon la commune la plus proche de la mer (MARENNES)
    .sort((a, b) => pri(b) - pri(a) || a.sea.rad - b.sea.rad || rank(a.c) - rank(b.c))
  if (!scored.length) { unplaced.push(`${p.name} (${p.n})`); continue }
  const best = scored[0]
  let dir = best.sea.dir
  if (!dir[0] && !dir[1]) { // centroïde déjà en mer (contour simplifié) : s'éloigner du centre du département le plus proche
    const near = deps.reduce((a, b) => (Math.hypot(a.c[0] - best.x, a.c[1] - best.z) < Math.hypot(b.c[0] - best.x, b.c[1] - best.z) ? a : b))
    const l = Math.hypot(best.x - near.c[0], best.z - near.c[1]) || 1
    dir = [(best.x - near.c[0]) / l, (best.z - near.c[1]) / l]
  }
  const lens = p.lens.sort((a, b) => a - b)
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1])
  ports.push({
    name: p.name, commune: best.c.properties.libgeo, dep: best.c.properties.dep,
    x: r4(best.sea.x + dir[0] * 0.012), z: r4(best.sea.z + dir[1] * 0.012), dir: dir.map(r4),
    n: p.n, rif: p.rif, len: lens.length ? lens[lens.length >> 1] : null,
    mat: top(p.mat).slice(0, 4), genre: top(p.genre)[0][0],
  })
}

// ---------- 5. sortie ----------
const localMeta = await readFile(new URL('public/data/local.json', root), 'utf8').then(JSON.parse, () => null)
const depthMeta = await readFile(new URL('public/data/depth.json', root), 'utf8').then(JSON.parse, () => null)
const depthHiMeta = await readFile(new URL('public/data/depth-hi.json', root), 'utf8').then(JSON.parse, () => null) // version détaillée (hi poly)
const heightHiMeta = await readFile(new URL('public/data/height-hi.json', root), 'utf8').then(JSON.parse, () => null) // relief de la vue Dedans
const waterMeta = await readFile(new URL('public/data/water.json', root), 'utf8').then(JSON.parse, () => null) // fleuves et lacs
const heightTilesMeta = await readFile(new URL('public/data/height-tiles.json', root), 'utf8').then(JSON.parse, () => null) // dalles de l'élément sélectionné
// ---------- 4. relief : altitude moyenne des communes → grille H_N×H_N ----------
const H_N = 192
const altByInsee = new Map()
const dbfDir = new URL('data/raw/altitude/files/', root)
for (const f of (await readdir(dbfDir)).filter((n) => n.endsWith('.dbf'))) {
  const b = await readFile(new URL(f, dbfDir))
  const count = b.readUInt32LE(4), headLen = b.readUInt16LE(8), recLen = b.readUInt16LE(10)
  const fields = {}
  for (let o = 32, pos = 1; b[o] !== 0x0d; o += 32) {
    const name = b.toString('latin1', o, o + 11).replace(/\0.*$/, '')
    fields[name] = [pos, b[o + 16]]
    pos += b[o + 16]
  }
  const read = (rec, name) => b.toString('latin1', rec + fields[name][0], rec + fields[name][0] + fields[name][1]).trim()
  for (let i = 0; i < count; i++) {
    const rec = headLen + i * recLen
    const z = Number(read(rec, 'Z_MOYEN'))
    if (Number.isFinite(z)) altByInsee.set(read(rec, 'INSEE_COM').padStart(5, '0'), Math.max(0, z))
  }
}
const sum = new Float32Array(H_N * H_N), cnt = new Uint16Array(H_N * H_N)
let joinedAlt = 0
for (const c of communes) {
  const alt = altByInsee.get(c.properties.codgeo)
  if (alt == null) continue
  joinedAlt++
  const [x, z] = place(flat(c.geometry.coordinates), c.properties.dep)
  const i = cellOf(x, H_N), j = cellOf(z, H_N)
  if (i < 0 || j < 0 || i >= H_N || j >= H_N) continue
  sum[j * H_N + i] += alt; cnt[j * H_N + i]++
}
let alt = new Float32Array(H_N * H_N).fill(-1)
const land = new Uint8Array(H_N * H_N)
for (let k = 0; k < alt.length; k++) {
  land[k] = idAt(((k % H_N) + 0.5) / H_N - 0.5, (Math.floor(k / H_N) + 0.5) / H_N - 0.5) ? 1 : 0
  if (cnt[k]) alt[k] = sum[k] / cnt[k]
}
const around = (src, k, use) => { // moyenne des voisins utiles
  const i = k % H_N, j = Math.floor(k / H_N)
  let s = 0, n = 0
  for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
    const a = i + di, b = j + dj
    if (a < 0 || b < 0 || a >= H_N || b >= H_N) continue
    const q = b * H_N + a
    if (use(q)) { s += src[q]; n++ }
  }
  return n ? s / n : -1
}
for (let pass = 0; pass < 80; pass++) { // cellules de terre sans commune : on diffuse depuis les voisines
  const next = alt.slice()
  let holes = 0
  for (let k = 0; k < alt.length; k++) if (land[k] && alt[k] < 0) { next[k] = around(alt, k, (q) => alt[q] >= 0); if (next[k] < 0) holes++ }
  alt = next
  if (!holes) break
}
const smooth = alt.slice() // un lissage léger, pour éviter les marches d'escalier entre communes
for (let k = 0; k < alt.length; k++) if (alt[k] >= 0) smooth[k] = (alt[k] + around(alt, k, (q) => alt[q] >= 0)) / 2
const altMax = Math.max(...smooth)
const height = Uint8Array.from(smooth, (v) => (v < 0 ? 0 : Math.max(1, Math.round((v / altMax) * 255))))
const depAlt = (code) => { // altitude la plus haute de la grille dans un département (contrôle)
  const id = deps.findIndex((d) => d.code === code) + 1
  let m = 0
  for (let k = 0; k < smooth.length; k++) if (idAt(((k % H_N) + 0.5) / H_N - 0.5, (Math.floor(k / H_N) + 0.5) / H_N - 0.5) === id) m = Math.max(m, smooth[k])
  return Math.round(m)
}

const out = {
  meta: {
    built: new Date().toISOString().slice(0, 10),
    sources: datasets.map(({ id, role, title, publisher, licence, page }) => ({ id, role, title, publisher, licence, page })),
  },
  years: { cars: cars.years, plans: plans.years },
  detail: [], // couches plus fines que le département (commune, EPCI, parcelle…) : c'est elles qui ouvrent la vue « Dedans »
  grids: {
    ids: { file: 'depid.bin', n: ID_N }, height: { file: 'height.bin', n: H_N, altMax: Math.round(altMax) },
    // profondeurs : produites à part par scripts/build-depth.mjs (archives Shom trop lourdes pour être gardées)
    ...(depthMeta ? { depth: depthMeta } : {}),
    ...(depthHiMeta ? { depthHi: depthHiMeta } : {}),
    // relief détaillé de la vue Dedans : produit à part par scripts/build-relief.mjs (BD ALTI de l'IGN)
    ...(heightHiMeta ? { heightHi: heightHiMeta } : {}),
    ...(heightTilesMeta ? { heightTiles: heightTilesMeta } : {}),
    // fleuves et lacs : produits à part par scripts/build-water.mjs (BD Carthage du Sandre)
    ...(waterMeta ? { water: waterMeta } : {}),
  },
  local: localMeta, // cartes locales d'outre-mer, produites par scripts/build-local.mjs
  proj: { k: K, scale, cx, cy }, // lon/lat → scène, pour les scripts qui ajoutent des grilles
  deps, ports,
}
await mkdir(new URL('public/data/', root), { recursive: true })
const json = JSON.stringify(out)
await writeFile(new URL('public/data/france.json', root), json)
await writeFile(new URL('public/data/depid.bin', root), ids)
await writeFile(new URL('public/data/height.bin', root), height)

// Profondeurs : depth.bin a été calculé avec les terres d'alors. Si des îles ont bougé depuis, leur ancien rivage
// (profondeur 0 hors de toute terre) et son halo sont effacés, puis comblés depuis la mer voisine.
for (const meta of [depthMeta, depthHiMeta].filter(Boolean)) {
  const D = meta.n, url = new URL(`public/data/${meta.file}`, root)
  const depth = new Uint8Array(await readFile(url))
  const isLand = (q) => ids[Math.floor((((q / D) | 0) + 0.5) / D * ID_N) * ID_N + Math.floor(((q % D) + 0.5) / D * ID_N)] !== 0
  const around = (q, r, fn) => {
    const i = q % D, j = (q / D) | 0
    for (let b = Math.max(0, j - r); b <= Math.min(D - 1, j + r); b++) for (let a = Math.max(0, i - r); a <= Math.min(D - 1, i + r); a++) fn(b * D + a)
  }
  const hole = new Uint8Array(D * D)
  let ghosts = 0
  for (let q = 0; q < D * D; q++) {
    if (depth[q] !== 0 || isLand(q)) continue
    let coast = false
    around(q, Math.max(2, Math.round(D / 96)), (k) => { if (isLand(k)) coast = true })
    if (coast) continue // vrai rivage, à la précision de la grille
    ghosts++
    around(q, Math.round(D / 24), (k) => { if (!isLand(k)) hole[k] = 1 })
  }
  for (let pass = 0; ghosts && pass < 400; pass++) {
    const fill = []
    for (let q = 0; q < D * D; q++) {
      if (!hole[q]) continue
      let s = 0, n = 0
      around(q, 1, (k) => { if (!hole[k] && !isLand(k)) { s += depth[k]; n++ } })
      if (n) fill.push(q, Math.min(255, Math.round(s / n) + 1))
    }
    if (!fill.length) break
    for (let k = 0; k < fill.length; k += 2) { depth[fill[k]] = fill[k + 1]; hole[fill[k]] = 0 }
  }
  if (ghosts) await writeFile(url, depth)
  console.log(`profondeurs ${meta.file.padEnd(12)} ${ghosts} mailles d'anciens rivages effacées`)
}

console.log(`départements        ${deps.length}  (grille ${ID_N}², plus petit : ${Math.min(...deps.map((d) => d.cells))} cellules)`)
console.log(`relief              ${joinedAlt}/${communes.length} communes avec altitude, grille ${H_N}², max ${Math.round(altMax)} m · Savoie ${depAlt('73')} m · Haute-Corse ${depAlt('2B')} m · Finistère ${depAlt('29')} m · Paris ${depAlt('75')} m`)
console.log(`voitures joints     ${joinedCars}/${deps.length}  années ${cars.years.join(', ')}  manquants : ${deps.filter((d) => !d.cars).map((d) => d.name).join(', ') || 'aucun'}`)
console.log(`plans joints        ${joinedPlans}/${deps.length}  années ${plans.years.join(', ')}`)
console.log(`navires             ${ships.length} lus, ${ports.reduce((n, p) => n + p.n, 0)} placés`)
console.log(`ports placés        ${ports.length}/${byPort.size}`)
console.log(`ports non placés    ${unplaced.join(', ') || 'aucun'}`)
console.log(`fichiers            france.json ${(json.length / 1024).toFixed(0)} Ko · depid.bin ${(ids.length / 1024).toFixed(0)} Ko · height.bin ${(height.length / 1024).toFixed(0)} Ko`)
console.log(ports.map((p) => `${p.name}→${p.commune} (${p.dep})`).join(' | '))
