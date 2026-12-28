import { afterAll, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { gunzipSync } from 'node:zlib'

import config from 'config'
import dao from 'dao'
import { gzipJson } from './gzip'
import { authMiddleware } from './middleware'
import { createJwt } from './session'

const app = new Hono()
const big = { list: Array.from({ length: 2000 }, (_, i) => ({ id: i, name: 'é spot' })) }
app.use('/z/*', gzipJson)
app.get('/z/big', (c) => c.json(big, 201))
app.get('/z/small', (c) => c.json({ a: 1 }))
app.get('/z/text', (c) => c.text('x'.repeat(20_000)))

test('gros JSON compressé, contenu et statut intacts', async () => {
  const r = await app.request('/z/big', { headers: { 'Accept-Encoding': 'br, gzip' } })
  const body = new Uint8Array(await r.arrayBuffer())
  expect(r.status).toBe(201)
  expect(r.headers.get('content-encoding')).toBe('gzip')
  expect(r.headers.get('content-length')).toBe(String(body.byteLength))
  expect(r.headers.get('vary')).toContain('Accept-Encoding')
  expect(JSON.parse(new TextDecoder().decode(gunzipSync(body) as any))).toEqual(big)
})

test('pas de compression : petit JSON, texte, client qui ne la lit pas ou la refuse', async () => {
  for (const [path, enc] of [['/z/small', 'gzip'], ['/z/text', 'gzip'], ['/z/big', ''], ['/z/big', 'gzip;q=0']]) {
    const r = await app.request(path, { headers: { 'Accept-Encoding': enc } })
    expect(r.headers.get('content-encoding')).toBeNull()
    expect((await r.text()).length).toBeGreaterThan(5)
  }
})

// Bun 1.1 : un corps lu seulement après une attente était perdu, et la requête restait figée
test('corps lu avant toute requête en base, JSON et formulaire', async () => {
  const secret = config.jwtSecret
  config.jwtSecret = 'test'
  const original = { ...dao.user }
  const add = dao.activity.add
  dao.activity.add = (async () => {}) as any
  let readBefore = false
  Object.assign(dao.user, {
    getRoles: mock(async () => {
      readBefore = req.bodyUsed
      return { roles: '["ROLE_USER"]', token_version: 0, pending: 0 }
    }),
    getLastActive: async () => null,
    touchActive: async () => {},
  })
  const own = new Hono()
  own.onError((e) => { throw e })
  own.use('*', authMiddleware)
  own.post('/json', async (c) => c.json(await c.req.json()))
  own.post('/form', async (c) => c.json(await c.req.parseBody()))
  const form = new FormData()
  form.set('a', 'é')
  let req: Request
  try {
    for (const [i, path, body, headers] of [[901, '/json', '{"a":"é"}', { 'Content-Type': 'application/json' }], [902, '/form', form, {}]] as const) {
      const auth = { Authorization: `Bearer ${createJwt(i, 't@example.test', [], 60, 0)}` }
      req = new Request(`http://localhost${path}`, { method: 'POST', body, headers: { ...headers, ...auth } })
      const r = await own.request(req)
      expect(await r.json()).toEqual({ a: 'é' })
      expect(readBefore).toBe(true)
    }
  } finally {
    config.jwtSecret = secret
    Object.assign(dao.user, original)
    dao.activity.add = add
  }
})
afterAll(() => mock.restore())
