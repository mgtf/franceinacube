// Tirage au sort de jeux de données dans le catalogue data.gouv.fr.
// usage : node scripts/draw.mjs [--seed 20261217] [--pages 45] [--picks 24]
// Pages aléatoires du catalogue → jeux ayant un petit fichier CSV/GeoJSON → tirage ordonné, légèrement pondéré par la popularité.
// Le tri final (couvre toute la France, se place sur la carte) reste à faire à la main sur la liste, dans l'ordre du tirage.
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? Number(process.argv[i + 1]) : def
}
const SEED = arg('seed', 20261217), PAGES = arg('pages', 45), PICKS = arg('picks', 24)
const PAGE_SIZE = 20, MIN_BYTES = 800, MAX_BYTES = 3_000_000
const API = 'https://www.data.gouv.fr/api/1/datasets/'

let s = SEED >>> 0
const rnd = () => { // mulberry32
  s = (s + 0x6d2b79f5) >>> 0
  let t = s
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const { total } = await (await fetch(`${API}?page_size=1`)).json()
const lastPage = Math.floor(total / PAGE_SIZE)
const pages = new Set()
while (pages.size < Math.min(PAGES, lastPage)) pages.add(1 + Math.floor(rnd() * lastPage))

const candidates = []
for (const page of pages) {
  const res = await fetch(`${API}?page_size=${PAGE_SIZE}&page=${page}`)
  if (!res.ok) { console.error(`page ${page} : HTTP ${res.status}`); continue }
  for (const d of (await res.json()).data) {
    if (d.archived || d.deleted) continue
    const files = d.resources.filter((r) => ['csv', 'geojson'].includes((r.format || '').toLowerCase()) && r.filesize > MIN_BYTES && r.filesize < MAX_BYTES)
    if (!files.length) continue
    const m = d.metrics || {}
    const weight = 1 + Math.log1p((m.views || 0) / 200) + Math.log1p(m.reuses || 0) + Math.log1p(m.followers || 0)
    const file = files.reduce((a, b) => (a.filesize < b.filesize ? a : b))
    candidates.push({ weight, title: d.title, id: d.id, publisher: d.organization?.name ?? '—', licence: d.license, page: d.page, format: file.format, bytes: file.filesize })
  }
}
console.log(`catalogue ${total} jeux · graine ${SEED} · ${pages.size} pages · ${candidates.length} candidats\n`)

const pool = [...candidates]
for (let n = 1; n <= PICKS && pool.length; n++) {
  let t = rnd() * pool.reduce((a, c) => a + c.weight, 0)
  const i = pool.findIndex((c) => (t -= c.weight) <= 0)
  const [c] = pool.splice(i < 0 ? pool.length - 1 : i, 1)
  console.log(`${String(n).padStart(2)}. ${c.title}\n    ${c.publisher} · ${c.licence} · ${c.format} ${(c.bytes / 1024).toFixed(0)} Ko · poids ${c.weight.toFixed(1)}\n    ${c.page}`)
}
