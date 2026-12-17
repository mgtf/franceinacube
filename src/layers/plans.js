import { color, float, floor, fract, min, sin, step, smoothstep, texture, time, uniform, positionWorld } from 'three/tsl'
import { bitmap } from '../shared.js'

// Part des communes couvertes par un plan de mobilité → réseau lumineux posé sur le terrain.
// Chaque cellule de la grille s'allume si son tirage (pixel du bitmap) est sous le taux : la densité du réseau suit le %.
export const plansOn = uniform(1)

// plan : nœud 0..1 lu par fragment dans la texture de valeurs par département
export function plansGlow(plan) {
  const p = positionWorld.xz.mul(95)
  const cell = floor(p), f = fract(p)
  const draw = texture(bitmap, cell.add(0.5).div(8)).r
  const lit = step(draw, plan)
  const d = min(min(f.x, float(1).sub(f.x)), min(f.y, float(1).sub(f.y)))
  const line = float(1).sub(smoothstep(0.05, 0.16, d))
  const pulse = sin(time.mul(1.8).add(draw.mul(40))).mul(0.3).add(0.7)
  return color(0xffc861).mul(line.mul(lit).mul(pulse).mul(plansOn).mul(1.6))
}

export const planValues = (deps, year) => deps.map((d) => (d.plans?.[year] ?? 0) / 100)
