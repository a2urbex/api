import { expect, test } from 'bun:test'

const { default: config } = await import('config')
Object.assign(config.encryption, { method: 'aes-256-cbc', iv: '0123456789abcdef', location: 'a'.repeat(32), favorite: 'b'.repeat(32), user: 'c'.repeat(32) })
const { default: dao } = await import('dao')
const { default: locationService } = await import('service/location')

const seen: any[] = []
let n = 0
;(dao.friend as any).getUserFriends = async () => [2]
;(dao.location as any).getCells = async (f: any) => (seen.push(f), [{ x: 32, y: 23, n, lat: 45, lon: 1 }])
;(dao.location as any).getList = async (f: any) => (seen.push(f), [{ id: 1, userId: 1, lat: 45, lon: 1, ownerPrivate: 0 }])
const member = { id: 1, roles: ['ROLE_USER'] } as any
const frame = [40, 0, 50, 10] as [number, number, number, number]

test('beaucoup de spots : des groupes, jamais de point ni de liste ; droits du membre appliqués', async () => {
  n = 3001
  seen.length = 0
  const r: any = await locationService.getWorld(member, { sources: [9], users: [77] } as any, frame, 3)
  expect(r.list).toBeUndefined()
  expect(r.count).toBe(3001)
  // case 32,23 au zoom 3 : 5,6° de large à partir de 0°, le groupe reste dans le cinquième central
  expect(r.cells[0].n).toBe(3001)
  expect(r.cells[0].lon).toBeCloseTo(0.4 * (360 / 64), 5)
  expect(r.cells[0].lat).toBeGreaterThan(42)
  expect(r.cells[0].lat).toBeLessThan(46)
  expect(seen.length).toBe(1)
  expect(seen[0].users).toEqual([1, 2])
  expect(seen[0].sources).toBeUndefined()
})

test('peu de spots : les vrais points, limités au cadre', async () => {
  n = 1
  seen.length = 0
  const r: any = await locationService.getWorld(member, {} as any, frame, 12)
  expect(r.cells).toBeUndefined()
  expect(r.list.length).toBe(1)
  expect(seen[1].bbox).toEqual(frame)
  expect(seen[1].users).toEqual([1, 2])
})

test('cadre : ramené au monde, refusé si faux', () => {
  expect(locationService.parseBbox([-100, -300, 100, 300])).toEqual([-85, -180, 85, 180])
  for (const bad of [null, [1, 2, 3], ['1', 2, 3, 4], [50, 0, 40, 10], [0, 200, 10, 300], [NaN, 0, 1, 1]]) expect(locationService.parseBbox(bad)).toBeNull()
})
