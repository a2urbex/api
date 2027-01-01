import { expect, test } from 'bun:test'

const { default: config } = await import('config')
Object.assign(config.encryption, { method: 'aes-256-cbc', iv: '0123456789abcdef', location: 'a'.repeat(32), favorite: 'b'.repeat(32), user: 'c'.repeat(32) })
const { default: dao } = await import('dao')
const { default: locationService, groupCells } = await import('service/location')

const seen: any[] = []
let n = 0
let alone: any[] = []
;(dao.friend as any).getUserFriends = async () => [2]
;(dao.location as any).getCells = async (f: any) => (seen.push(f), [{ x: 32, y: 23, n, id: 8, lat: 45, lon: 1 }, ...alone])
;(dao.location as any).getList = async (f: any) => (seen.push(f), [{ id: 1, userId: 1, lat: 45, lon: 1, ownerPrivate: 0 }])
const member = { id: 1, roles: ['ROLE_USER'] } as any
const frame = [40, 0, 50, 10] as [number, number, number, number]

test('beaucoup de spots : des groupes, jamais de point ni de liste ; droits du membre appliqués', async () => {
  n = 3001
  seen.length = 0
  const r: any = await locationService.getWorld(member, { sources: [9], users: [77] } as any, frame, 3)
  expect(r.list).toEqual([])
  expect(r.count).toBe(3001)
  expect(r.cells).toEqual([{ n: 3001, lat: 45, lon: 1 }])
  expect(r.dots).toEqual([[45, 1, 3001]])
  expect(seen.length).toBe(1)
  expect(seen[0].users).toEqual([1, 2])
  expect(seen[0].sources).toBeUndefined()
})

test('groupes : aucun spot perdu, jamais deux groupes trop proches, posés sur la case la plus dense', () => {
  const cells = Array.from({ length: 4000 }, (_, i) => ({ id: i, n: 1 + ((i * 7919) % 50), lat: 43 + ((i * 0.6180339) % 1) * 7, lon: -4 + ((i * 0.7548776) % 1) * 11 }))
  const groups = groupCells(cells, 6)
  const sum = (l: { n: number }[]) => l.reduce((s, c) => s + c.n, 0)
  expect(sum(groups)).toBe(sum(cells))
  const k = (256 * 2 ** 6) / 360
  const px = groups.map((g) => [(g.lon + 180) * k, (Math.log(Math.tan(Math.PI / 4 + (g.lat * Math.PI) / 360)) * 180 / Math.PI) * k])
  for (let i = 0; i < px.length; i++) for (let j = 0; j < i; j++) expect(Math.hypot(px[i][0] - px[j][0], px[i][1] - px[j][1])).toBeGreaterThan(43.9)
  for (const g of groups) expect(cells.find((c) => c.id === g.id)!.lat).toBe(g.lat)
})

test('un spot seul dans sa case : le vrai spot, jamais un groupe de 1', async () => {
  n = 3001
  alone = [{ x: 40, y: 23, n: 1, id: 7, lat: 46, lon: 47 }]
  seen.length = 0
  const r: any = await locationService.getWorld(member, {} as any, frame, 3)
  alone = []
  expect(r.count).toBe(3002)
  expect(r.cells.map((c: any) => c.n)).toEqual([3001])
  expect(r.list.length).toBe(1)
  expect(seen[1].ids).toEqual([7])
  expect(seen[1].users).toEqual([1, 2])
})

test('case avec un type connu : son icône, à la place du spot typé', async () => {
  n = 3001
  alone = [{ x: 40, y: 23, n: 2, id: 7, lat: 46, lon: 47, typed: 'fa-train,46.01,47.02' }]
  const r: any = await locationService.getWorld(member, {} as any, frame, 3)
  alone = []
  expect(r.dots).toEqual([[45, 1, 3001], [46.01, 47.02, 2, 'fa-train']])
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
