// Ciel observé : les derniers relevés SYNOP de Météo-France (data.gouv.fr, « Archive Synop OMM ») → public/data/sky.json.
// Le fichier source (toute l'année, ~32 Mo) est lu en flux et n'est pas gardé. À relancer à la main : npm run sky
import { readFile, writeFile } from 'node:fs/promises'
import { createGunzip } from 'node:zlib'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'

const root = new URL('..', import.meta.url)
const { proj } = JSON.parse(await readFile(new URL('public/data/france.json', root), 'utf8'))
const url = `https://meteofrance.s3.sbg.io.cloud.ovh.net/data/OBS/SYNOP/synop_${new Date().getUTCFullYear()}.csv.gz`
const res = await fetch(url)
if (!res.ok) throw new Error(`HTTP ${res.status} sur ${url}`)

const lines = createInterface({ input: Readable.fromWeb(res.body).pipe(createGunzip()), crlfDelay: Infinity })
let col = null
const KEEP = 24 // trois jours de relevés (un toutes les 3 h) : de quoi revenir sur la dernière pluie
const byTime = new Map(), places = new Map()
const num = (v) => (v === '' || v == null ? null : Number(v))
// Type de précipitation d'après le temps présent (code ww du relevé) : 1 bruine, 2 pluie, 3 averse, 4 neige.
// Sans code mais avec de l'eau mesurée dans l'heure, c'est de la pluie.
const kind = (ww, rr) => {
  if (ww >= 50 && ww <= 59) return 1
  if (ww >= 60 && ww <= 69) return 2
  if ((ww >= 70 && ww <= 79) || ww === 85 || ww === 86) return 4
  if (ww >= 80 && ww <= 99) return 3
  return rr > 0 ? 2 : 0
}
for await (const line of lines) {
  const c = line.split(';')
  if (!col) { col = Object.fromEntries(c.map((n, i) => [n, i])); continue }
  const lat = Number(c[col.lat]), lon = Number(c[col.lon])
  if (!(lat > 41 && lat < 51.6 && lon > -5.6 && lon < 9.8)) continue // métropole : l'outre-mer est déplacé sur la carte
  const time = c[col.validity_time], id = c[col.geo_id_wmo]
  if (!places.has(id)) places.set(id, { name: c[col.name], x: Math.round((lon * proj.k - proj.cx) * proj.scale * 1e4) / 1e4, z: Math.round(-(lat - proj.cy) * proj.scale * 1e4) / 1e4 })
  if (!byTime.has(time)) byTime.set(time, new Map())
  const ww = num(c[col.ww]), vv = num(c[col.vv])
  const rr = num(c[col.rr1]) ?? (num(c[col.rr3]) != null ? num(c[col.rr3]) / 3 : null) // pluie, mm par heure
  byTime.get(time).set(id, [
    // nébulosité totale en % ; à défaut, celle de l'étage bas, donnée en octas (9 = ciel invisible)
    num(c[col.n]) ?? (num(c[col.nbas]) != null ? Math.min(8, num(c[col.nbas])) * 12.5 : null),
    num(c[col.hnuage1]) ?? num(c[col.hbas]), // hauteur mesurée de la base des nuages, en mètres
    num(c[col.hnuage2]), // deuxième couche, quand elle est vue
    num(c[col.ff]), num(c[col.dd]), // vent moyen (m/s) et direction d'où il vient (degrés)
    rr == null ? null : Math.round(rr * 10) / 10,
    kind(ww, rr),
    (ww >= 40 && ww <= 49) || (vv != null && vv < 1000) ? 1 : 0, // brouillard
    ww === 17 || ww === 29 || (ww >= 91 && ww <= 99) ? 1 : 0, // orage
  ])
}
// les dernières heures où le réseau a vraiment répondu
const kept = [...byTime.keys()].filter((t) => byTime.get(t).size >= 100).sort().slice(-KEEP)
const ids = [...places.keys()].filter((id) => kept.some((t) => byTime.get(t).has(id)))
const times = kept.map((time) => ({ time, obs: ids.map((id) => byTime.get(time).get(id) ?? null) }))
const out = { source: 'Archive Synop OMM, Météo-France (data.gouv.fr)', fields: ['n', 'h', 'h2', 'ff', 'dd', 'rr', 'p', 'fog', 'storm'], stations: ids.map((id) => places.get(id)), times }
const json = JSON.stringify(out)
await writeFile(new URL('public/data/sky.json', root), json)
const KINDS = ['', 'bruine', 'pluie', 'averse', 'neige']
console.log(`sky.json : ${times.length} relevés, ${ids.length} stations, ${Math.round(json.length / 1024)} Ko`)
for (const t of times) {
  const o = t.obs.filter(Boolean), c = (f) => o.filter(f).length
  console.log(`  ${t.time} · ${[1, 2, 3, 4].map((k) => `${KINDS[k]} ${c((v) => v[6] === k)}`).join(' · ')} · brouillard ${c((v) => v[7])} · orage ${c((v) => v[8])}`)
}
