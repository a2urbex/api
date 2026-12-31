import { expect, test } from 'bun:test'

const { default: config } = await import('config')
Object.assign(config.encryption, { method: 'aes-256-cbc', iv: '0123456789abcdef', location: 'a'.repeat(32), favorite: 'b'.repeat(32), user: 'c'.repeat(32) })
const { default: utils } = await import('@core/utils')
const { hasWord, readIds } = await import('./wordRemover')

test('mot entier : accents et casse ignorés, pas de morceau de mot', () => {
  expect(hasWord('Panneau INFORMATION 3', 'information')).toBe(true)
  expect(hasWord('Église (ruine)', 'eglise')).toBe(true)
  expect(hasWord('Informations', 'information')).toBe(false)
  expect(hasWord('Désinformation', 'information')).toBe(false)
  expect(hasWord('Mine d’or', 'mine')).toBe(true)
  expect(hasWord('a.b', 'a+b')).toBe(false)
})

test('suppression : une seule entrée invalide bloque tout le lot', () => {
  const id = utils.encrypt('12', 'location')
  expect(readIds([id])).toEqual([12])
  for (const bad of [[], null, [id, 'x'], [id, 5], Array(2001).fill(id)]) expect(() => readIds(bad)).toThrow()
})
