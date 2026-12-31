import { beforeEach, expect, test } from 'bun:test'

const { default: config } = await import('config')
Object.assign(config.encryption, { method: 'aes-256-cbc', iv: '0123456789abcdef', location: 'a'.repeat(32), favorite: 'b'.repeat(32), user: 'c'.repeat(32) })
const { default: dao } = await import('dao')
const { default: locationService } = await import('service/location')

const seen: any[] = []
beforeEach(() => {
  seen.length = 0
  ;(dao.friend as any).getUserFriends = async (id: number) => (id === 1 ? [2, 3] : [1])
  ;(dao.favorite as any).getUsers = async () => [1, 2, 3]
  ;(dao.location as any).getCount = async () => ({ total: 0 })
  ;(dao.location as any).getList = async (f: any) => (seen.push(f), [])
})
const read = async (user: any, filters: any = { favoriteId: 9 }) => {
  await locationService.getLocations(user, { ...filters })
  const { statusScope, users } = seen.pop()
  return { statusScope, users }
}

test('liste partagée : même lecture pour tous les membres, quels que soient leurs amis et leur rôle', async () => {
  const same = { statusScope: [1, 2, 3], users: undefined }
  expect(await read({ id: 1, roles: ['ROLE_ADMIN'] })).toEqual(same)
  expect(await read({ id: 2, roles: ['ROLE_SUPERUSER'] })).toEqual(same)
  expect(await read({ id: 3, roles: ['ROLE_USER'] })).toEqual(same)
})

test('lien partagé hors de la liste : statut global seulement, connecté ou non', async () => {
  const same = { statusScope: [], users: undefined }
  expect(await read(null)).toEqual(same)
  expect(await read({ id: 8, roles: ['ROLE_USER'] })).toEqual(same)
})

test('carte globale inchangée : un membre reste limité à ses spots et à ceux de ses amis', async () => {
  expect(await read({ id: 2, roles: ['ROLE_USER'] }, {})).toEqual({ statusScope: [2, 1], users: [2, 1] })
})
