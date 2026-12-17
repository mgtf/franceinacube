import { uniform } from 'three/tsl'

// Taux de motorisation des ménages → teinte du département, du clair (peu de ménages avec voiture) au violet foncé (beaucoup).
// Presque tous les départements sont entre 75 et 92 % : l'échelle démarre à FLOOR pour que leurs écarts se voient.
export const carsOn = uniform(1)
export const CAR_COLORS = [0xd9cdea, 0x55168c]
const FLOOR = 65

export function carScale(deps) {
  const all = deps.flatMap((d) => (d.cars ? Object.values(d.cars) : []))
  return { floor: FLOOR, max: Math.max(...all) } // échelle commune à toutes les années
}

// 0..1 par département, ou null sans donnée
export function carValues(deps, year) {
  const { floor, max } = carScale(deps)
  return deps.map((d) => {
    const v = d.cars?.[year]
    return v == null ? null : Math.min(1, Math.max(0, (v - floor) / (max - floor)))
  })
}
