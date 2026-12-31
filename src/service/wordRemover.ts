import { HTTPException } from 'hono/http-exception'

import dao from 'dao'
import utils from '@core/utils'

export const MAX_RESULTS = 2000
const MAX_SCAN = 50_000

const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

export const hasWord = (name: string, text: string) => {
  const word = plain(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'u').test(plain(name))
}

export const searchSpots = async (q: unknown, whole: boolean) => {
  const text = typeof q === 'string' ? q.trim() : ''
  if (text.length < 2 || text.length > 100) throw new HTTPException(400, { message: 'Type at least 2 characters' })
  const rows: any[] = (await dao.location.searchByName(text, whole ? MAX_SCAN : MAX_RESULTS + 1)) || []
  const found = whole ? rows.filter((r) => hasWord(r.name, text)) : rows
  return {
    more: found.length > MAX_RESULTS,
    list: found.slice(0, MAX_RESULTS).map((r) => ({
      ...r,
      id: utils.encrypt(r.id.toString(), 'location'),
      image: utils.getImageUrl(r.image || r.image_maps),
      image_maps: undefined,
      saved: !!r.saved,
    })),
  }
}

export const readIds = (ids: unknown): number[] => {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_RESULTS) throw new HTTPException(400, { message: `Select between 1 and ${MAX_RESULTS} spots` })
  return ids.map((id) => {
    let n = NaN
    try {
      n = Number(utils.decrypt(id, 'location'))
    } catch {}
    if (!Number.isInteger(n) || n <= 0) throw new HTTPException(400, { message: 'Invalid spot' })
    return n
  })
}
