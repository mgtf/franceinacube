import { SHIPS_PER_HULL } from './layers/ships.js'
import { carScale, CAR_COLORS } from './layers/cars.js'
import { KINDS } from './layers/sky.js'

const fmt = (v) => (v == null ? 'non disponible' : `${v.toLocaleString('fr-FR')} %`)

export function buildUi(data, state, onChange, viewList, onView, onSky) {
  const layers = [
    { key: 'cars', label: 'Ménages avec voiture', hint: 'couleur du département', legend: true, years: data.years.cars },
    { key: 'plans', label: 'Plans de mobilité', hint: 'réseau lumineux sur le terrain', years: data.years.plans },
    { key: 'ships', label: 'Navires professionnels', hint: `1 coque = ${SHIPS_PER_HULL} navires, couleur = matériau` },
  ]
  if (data.grids.water) layers.push({ key: 'water', label: 'Fleuves et lacs', hint: `${data.grids.water.rivers.toLocaleString('fr-FR')} cours d'eau de plus de 25 km, ${data.grids.water.lakes} lacs` })
  if (data.sky) layers.push({ key: 'sky', label: 'Ciel', hint: 'nuages, vent, pluie, brouillard, orage : relevés des stations météo' })
  layers.push({ key: 'top', label: 'Vue de dessus', hint: 'à la verticale, nord en haut, sans perspective : on voit ce que survolent les nuages' })
  layers.push({ key: 'hi', label: 'Hi poly', hint: 'maillages détaillés, reflets dans l’eau, ombres de contact, profondeur de champ · éteint : low poly, le plus léger' })
  const box = document.getElementById('layers')
  const rows = {}
  let storm = null, strikes = 0, stormTimer = 0, skyWhen = null, skyRain = null, skyAt = 0
  for (const l of layers) {
    const row = document.createElement('div')
    rows[l.key] = row
    row.className = 'layer'
    const sw = Object.assign(document.createElement('button'), { type: 'button', className: 'switch', textContent: l.label })
    sw.setAttribute('role', 'switch')
    // calque éteint : seul l'interrupteur reste, le détail en dessous (années, légende, relevé) est masqué
    const sync = () => { sw.setAttribute('aria-checked', state[l.key].on); row.classList.toggle('off', !state[l.key].on) }
    sw.onclick = () => { state[l.key].on = !state[l.key].on; sync(); onChange() }
    sync()
    row.append(sw)
    if (l.years) {
      const seg = document.createElement('div')
      seg.className = 'years'
      const btns = l.years.map((y) => {
        const b = Object.assign(document.createElement('button'), { type: 'button', textContent: y })
        b.onclick = () => { state[l.key].year = y; mark(); onChange() }
        seg.append(b)
        return b
      })
      const mark = () => btns.forEach((b) => b.setAttribute('aria-pressed', b.textContent === state[l.key].year))
      mark()
      row.append(seg)
    }
    // la légende sous l'interrupteur fait partie de la cible : au doigt comme à la souris, elle bascule le calque elle aussi
    const hint = Object.assign(document.createElement('small'), { textContent: l.hint, className: 'toggle' })
    hint.onclick = () => sw.click()
    row.append(hint)
    if (l.legend) { // légende : dégradé et bornes de l'échelle
      const { floor, max } = carScale(data.deps)
      const hex = (c) => `#${c.toString(16).padStart(6, '0')}`
      const lg = Object.assign(document.createElement('div'), { className: 'legend' })
      const bar = document.createElement('i')
      bar.style.background = `linear-gradient(90deg, ${hex(CAR_COLORS[0])}, ${hex(CAR_COLORS[1])})`
      lg.append(`≤ ${floor} %`, bar, `${max.toLocaleString('fr-FR')} %`)
      row.append(lg)
    }
    if (l.key === 'sky') {
      // le relevé affiché, et deux boutons pour remonter le temps (un relevé toutes les 3 h)
      const nav = Object.assign(document.createElement('div'), { className: 'years' })
      const prev = Object.assign(document.createElement('button'), { type: 'button', textContent: '◀' })
      const next = Object.assign(document.createElement('button'), { type: 'button', textContent: '▶' })
      skyWhen = Object.assign(document.createElement('button'), { type: 'button', disabled: true })
      skyWhen.style.flex = '3'
      prev.onclick = () => skyAt > 0 && onSky(skyAt - 1)
      next.onclick = () => skyAt < data.sky.times.length - 1 && onSky(skyAt + 1)
      nav.append(prev, skyWhen, next)
      // ce qui tombe dans ce relevé, puis le témoin d'orage qui clignote à chaque éclair
      skyRain = Object.assign(document.createElement('small'), {})
      storm = Object.assign(document.createElement('div'), { className: 'storm' })
      storm.append(document.createElement('i'), document.createElement('span'))
      row.append(nav, skyRain, storm)
    }
    box.append(row)
  }

  // Les vues : mêmes boutons que la molette. La dernière (Près) n'est proposée qu'avec un élément sélectionné.
  const views = document.createElement('div')
  views.className = 'layer'
  const vseg = Object.assign(document.createElement('div'), { className: 'years' })
  const vbtns = viewList.map((v, i) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: v.name })
    b.onclick = () => onView(i)
    vseg.append(b)
    return b
  })
  let viewAt = 0, nearAt = [false, false]
  const last = vbtns.length - 1
  function paintViews() {
    vbtns[last].hidden = !nearAt[0]
    vbtns.forEach((b, k) => b.setAttribute('aria-pressed', nearAt[1] ? k === last : k === viewAt))
  }
  views.append(vseg, Object.assign(document.createElement('small'), { textContent: 'vue : molette ou boutons · clic : centrer un élément · deux doigts, clic droit ou flèches : déplacer la carte' }))
  box.append(views)

  const src = document.getElementById('src')
  const seen = new Set()
  src.append('Sources data.gouv.fr : ')
  for (const s of data.meta.sources) {
    if (seen.has(s.page)) continue
    seen.add(s.page)
    if (seen.size > 1) src.append(' · ')
    src.append(Object.assign(document.createElement('a'), { href: s.page, target: '_blank', rel: 'noopener', textContent: `${s.title} (${s.publisher}, ${s.licence})` }))
  }

  const tip = document.getElementById('tip')
  const line = (label, value) => {
    const d = document.createElement('div')
    d.append(Object.assign(document.createElement('span'), { textContent: `${label} : ` }), value)
    return d
  }
  return {
    setSky(frame, i) { // un relevé vient d'être affiché
      skyAt = i
      skyWhen.textContent = new Date(frame.time).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' }) + (frame.demo ? ' · démo' : '')
      const count = (f) => frame.stations.filter(f).length
      const wet = [1, 2, 3, 4].map((k) => [KINDS[k], count((s) => s.p === k)]).filter(([, n]) => n)
      skyRain.textContent = wet.length ? `stations sous ${wet.map(([name, n]) => `${name} ${n}`).join(' · ')}` : 'aucune précipitation dans ce relevé'
      const n = count((s) => s.storm)
      strikes = 0
      storm.classList.toggle('none', !n)
      storm.classList.remove('flash')
      storm.lastChild.textContent = n ? `${n} station${n > 1 ? 's' : ''} en orage · en attente d’un éclair` : 'aucun orage dans ce relevé : pas d’éclair'
    },
    strike(name) { // appelé par la scène à chaque éclair
      if (!storm) return
      strikes++
      storm.lastChild.textContent = `éclair n° ${strikes} · ${name}`
      storm.classList.remove('flash')
      void storm.offsetWidth // relance l'animation
      storm.classList.add('flash')
      clearTimeout(stormTimer)
      stormTimer = setTimeout(() => storm.classList.remove('flash'), 1600)
    },
    markView(i) {
      viewAt = i
      paintViews()
      rows.hi.hidden = i === 0 // la vue Cube est toujours en low poly : l'interrupteur n'y changerait rien, on ne le propose pas
    },
    markNear(can, on) { // appelé à chaque image : ne touche au DOM que si ça change
      if (nearAt[0] === can && nearAt[1] === on) return
      nearAt = [can, on]
      paintViews()
    },
    show(hit, x, y) {
      if (!hit) { tip.style.display = 'none'; return }
      tip.replaceChildren()
      if (hit.dep) {
        const d = hit.dep
        tip.append(Object.assign(document.createElement('b'), { textContent: `${d.name} (${d.code})` }),
          Object.assign(document.createElement('span'), { textContent: d.regName }),
          line(`Ménages avec voiture, ${state.cars.year}`, fmt(d.cars?.[state.cars.year])),
          line(`Communes avec plan de mobilité, ${state.plans.year}`, fmt(d.plans?.[state.plans.year])))
      } else {
        const p = hit.port
        tip.append(Object.assign(document.createElement('b'), { textContent: p.name }),
          Object.assign(document.createElement('span'), { textContent: `placé à ${p.commune} (${p.dep})` }),
          line('Navires enregistrés', p.n.toLocaleString('fr-FR') + (p.rif ? `, dont ${p.rif} au registre international` : '')),
          line('Longueur médiane', p.len ? `${p.len.toLocaleString('fr-FR')} m` : 'non disponible'),
          line('Navigation la plus fréquente', p.genre),
          line('Coques', p.mat.map(([m, n]) => `${m.toLowerCase()} ${n}`).join(', ')))
      }
      tip.style.display = 'block'
      tip.style.left = `${Math.min(x + 14, innerWidth - 280)}px`
      tip.style.top = `${Math.min(y + 14, innerHeight - 170)}px`
    },
  }
}

export function fatal(message) {
  const el = document.getElementById('fatal')
  el.textContent = message
  el.style.display = 'grid'
  document.getElementById('panel').style.display = 'none'
}
