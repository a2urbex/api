import { afterAll, beforeEach, expect, mock, spyOn, test } from 'bun:test'

// Droits, limites et journaux de la recherche par trajet, sans base ni réseau
const { default: config } = await import('config')
Object.assign(config.encryption, { method: 'aes-256-cbc', iv: '0123456789abcdef', location: 'a'.repeat(32), favorite: 'b'.repeat(32), user: 'c'.repeat(32) })
const { default: dao } = await import('dao')
const { default: locationService } = await import('service/location')
const { getRoute } = await import('./route')

const seen: any[] = []
const spot = (id: number, userId: number) => ({ id, userId, lat: 45, lon: 1 + id / 10, ownerPrivate: 0 })
;(dao.friend as any).getUserFriends = async () => [2]
;(dao.location as any).getPositions = async (f: any) => (seen.push(f), [spot(3, 1), spot(1, 1), spot(2, 2)])
;(dao.location as any).getList = async (f: any) => (seen.push(f), [spot(1, 1), spot(2, 2), spot(3, 1)])
const route = { points: [[45, 1], [45, 2]] as [number, number][], distance: 80_000 }

const realFetch = globalThis.fetch
let answer: () => Response | Promise<Response>
const calls: string[] = []
globalThis.fetch = mock(async (url: any) => (calls.push(String(url)), answer())) as any
const logs = [spyOn(console, 'error').mockImplementation(() => {}), spyOn(console, 'log').mockImplementation(() => {})]
const good = () => Response.json({ code: 'Ok', routes: [{ distance: 1000, geometry: { coordinates: [[1, 45], [2, 45]] } }] })
beforeEach(() => { answer = good; seen.length = 0; calls.length = 0 })
afterAll(() => { globalThis.fetch = realFetch; logs.forEach((l) => l.mockRestore()) })
const status = (p: Promise<unknown>) => p.then(() => 200, (e) => e.status)

test('membre : ses spots et ceux de ses amis aux deux lectures, filtre par source retiré', async () => {
  const r = await locationService.getAlongRoute({ id: 1, roles: ['ROLE_USER'] } as any, { sources: [9], users: [77] } as any, route, 5000)
  expect(seen.length).toBe(2)
  for (const f of seen) {
    expect(f.users).toEqual([1, 2])
    expect(f.statusScope).toEqual([1, 2])
    expect(f.sources).toBeUndefined()
  }
  expect(r.list.map((l: any) => l.routeM)).toEqual(r.list.map((l: any) => l.routeM).sort((a: number, b: number) => a - b))
  expect(r.list.every((l: any) => typeof l.id === 'string')).toBe(true)
})

test('trajet gardé par compte, jamais partagé ; panne non décomptée et sans position dans les journaux', async () => {
  await getRoute(1, [44.838, -0.579], [45.764, 4.836])
  await getRoute(1, [44.838, -0.579], [45.764, 4.836])
  expect(calls.length).toBe(1)
  await getRoute(2, [44.838, -0.579], [45.764, 4.836])
  expect(calls.length).toBe(2)

  answer = () => Promise.reject(new Error('failed https://osrm.example/route/v1/driving/-0.579,44.111'))
  expect(await status(getRoute(3, [44.111, -0.579], [45, 4]))).toBe(502)
  expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toMatch(/44\.|0\.579|osrm\.example/)
})

test('8 appels par minute pour toute l’app', async () => {
  const results: number[] = []
  // les précédents comptent aussi : au 9e appel, refus ; 3 en attente au plus
  for (let i = 0; i < 6; i++) results.push(await status(getRoute(10 + i, [40 + i, 1], [41 + i, 2])))
  expect(results).toEqual([200, 200, 200, 200, 200, 503])
}, 12_000)
