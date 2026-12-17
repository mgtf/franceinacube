// Télécharge chaque entrée de datasets.json dans data/raw/<id>/ (ignore ce qui est déjà là).
import { readFile, writeFile, mkdir, access } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'

const root = new URL('..', import.meta.url)
const datasets = JSON.parse(await readFile(new URL('datasets.json', root), 'utf8'))

for (const d of datasets) {
  if (d.external) { console.log(`à part        ${d.id} : ${d.external}`); continue }
  const dir = new URL(`data/raw/${d.id}/`, root)
  const target = new URL(d.file, dir)
  await mkdir(dir, { recursive: true })
  try {
    await access(target)
    console.log(`déjà présent  ${d.id}/${d.file}`)
    continue
  } catch {}
  const res = await fetch(d.url)
  if (!res.ok) throw new Error(`${d.id}: HTTP ${res.status} sur ${d.url}`)
  const buf = Buffer.from(await res.arrayBuffer())
  await writeFile(target, buf)
  console.log(`téléchargé    ${d.id}/${d.file}  ${(buf.length / 1024).toFixed(0)} Ko`)
  // archives : on n'extrait que les fichiers utiles au build
  if (d.unzip) execFileSync('unzip', ['-o', '-q', '-j', target.pathname, d.unzip, '-d', new URL('files/', dir).pathname])
}
