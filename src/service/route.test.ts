import { describe, expect, test } from 'bun:test'
import { displayLine, distance, locate, parseOsrm, parseOsrmUrl, parseRouteInput, sections, simplify, type Point } from './route'

const P = (lat: any, lon: any) => ({ lat, lon })
const status = (fn: () => unknown) => {
  try {
    fn()
    return 200
  } catch (e: any) {
    return e.status
  }
}
const input = (o: any = {}) => ({ from: P(44.838, -0.579), to: P(45.764, 4.836), radiusKm: 5, ...o })

describe('saisie', () => {
  test('valide, arrondie à 3 décimales', () => {
    expect(parseRouteInput(input({ from: P(44.83812, -0.57918) }))).toEqual({ from: [44.838, -0.579], to: [45.764, 4.836], radius: 5000 })
  })
  test.each([
    [null], [{}], [input({ radiusKm: 0 })], [input({ radiusKm: 51 })], [input({ radiusKm: 2.5 })], [input({ radiusKm: '5' })],
    [input({ from: P('44', 1) })], [input({ from: P(91, 1) })], [input({ to: P(1, 181) })], [input({ to: P(NaN, 1) })], [input({ to: P(null, 1) })],
    [input({ to: P(44.838, -0.579) })],
  ])('refusée %#', (b) => expect(status(() => parseRouteInput(b))).toBe(400))
  test('trop loin à vol d’oiseau', () => expect(status(() => parseRouteInput(input({ to: P(60, 25) })))).toBe(422))
})

describe('adresse OSRM', () => {
  test.each([['https://osrm.example.com/', 'https://osrm.example.com'], ['http://localhost:5000', 'http://localhost:5000'], ['http://127.0.0.1:1/x/', 'http://127.0.0.1:1/x']])('acceptée %s', (a, b) => expect(parseOsrmUrl(a)).toBe(b))
  test.each(['http://osrm.example.com', 'http://169.254.169.254', 'file:///etc/passwd', 'https://a:b@x.fr', 'https://x.fr?a=1', 'http://localhost.evil.fr', '', 'x'])('refusée %s', (a) => expect(parseOsrmUrl(a)).toBeNull())
})

describe('réponse OSRM', () => {
  const ok = (coordinates: any, distance: any = 1000, o = {}) => ({ code: 'Ok', routes: [{ distance, geometry: { coordinates } }], ...o })
  test('lat et lon remises dans l’ordre', () => expect(parseOsrm(ok([[1, 45], [2, 46]])).points).toEqual([[45, 1], [46, 2]]))
  test.each([[{}], [{ code: 'Ok' }], [ok([[1, 45]])], [ok([[1, 45], ['2', 46]])], [ok([[1, 45], [2, 95]])], [ok([[1, 45], null])], [ok([[1, 45], [2, 46]], null)], [ok(Array(50_001).fill([1, 45]))]])('incohérente %#', (d) => expect(status(() => parseOsrm(d))).toBe(502))
  test.each([[{ code: 'NoRoute' }], [{ code: 'NoSegment' }], [ok([[1, 45], [2, 46]], 1_500_001)], [ok([[179, 45], [-179, 46]])], [ok([[1, 45], [2, 46]], 9, { waypoints: [{ distance: 17_853_647 }] })]])('sans trajet possible %#', (d) => expect(status(() => parseOsrm(d))).toBe(422))
})

describe('distance au trajet', () => {
  const line: Point[] = Array.from({ length: 2001 }, (_, i) => [45 + Math.sin(i / 40) * 0.05, i / 400])
  const real = (p: Point, pts: Point[]) => {
    let best = Infinity
    for (let i = 1; i < pts.length; i++) for (let k = 0; k <= 20; k++) best = Math.min(best, distance(p, [pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * k) / 20, pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * k) / 20]))
    return best
  }
  for (const km of [1, 5, 50]) {
    test(`${km} km : même résultat qu’un calcul exhaustif`, () => {
      const r = km * 1000
      const parts = sections(simplify(line, Math.min(100, r * 0.01)), r)
      let seed = 7
      const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
      let inside = 0
      for (let n = 0; n < 250; n++) {
        const p: Point = [45 + (rnd() - 0.5) * km * 0.05, rnd() * 5.4 - 0.2]
        const exact = real(p, line), got = locate(p, parts, r)
        if (Math.abs(exact - r) < r * 0.02) continue // bord : tolérance de 2 %
        expect(!!got).toBe(exact < r)
        if (got) { inside++; expect(Math.abs(got.off - exact)).toBeLessThan(Math.max(15, r * 0.02)) }
      }
      expect(inside).toBeGreaterThan(20)
    })
  }
  test('40 sections au plus, position croissante', () => {
    const parts = sections(line, 5000)
    expect(parts.length).toBeLessThanOrEqual(41)
    const at = [0.5, 2, 4.5].map((lon) => locate([45, lon], parts, 50_000)!.at)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })
  test('tracé affiché : 5 000 points au plus, extrémités gardées', () => {
    const noisy: Point[] = Array.from({ length: 40_000 }, (_, i) => [45 + (i % 2) * 0.0004, i / 4000])
    const t = performance.now()
    const out = displayLine(noisy)
    expect(performance.now() - t).toBeLessThan(1000) // ne doit pas bloquer l'API
    expect(out.length).toBeLessThanOrEqual(5000)
    expect([out[0], out.at(-1)]).toEqual([noisy[0], noisy.at(-1)!])
  })
})
