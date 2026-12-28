import { createMiddleware } from 'hono/factory'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

const pack = promisify(gzip)
const MIN = 10 * 1024 // en dessous, le gain ne vaut pas le calcul

/**
 * Compresse les grosses réponses JSON (la carte d'un pays : 14 Mo, 1,5 Mo une fois compressée).
 * Hors du fil principal : l'API continue de répondre pendant ce temps.
 */
export const gzipJson = createMiddleware(async (c, next) => {
  await next()
  const { headers, status, body } = c.res
  if (!body || headers.has('content-encoding') || !headers.get('content-type')?.includes('application/json')) return
  headers.append('Vary', 'Accept-Encoding')
  if (!/\bgzip\b(?!\s*;\s*q=0(\.0*)?\s*(,|$))/i.test(c.req.header('accept-encoding') || '')) return

  const raw = new Uint8Array(await c.res.arrayBuffer())
  const kept = new Headers(headers)
  let out: Uint8Array = raw
  if (raw.byteLength >= MIN) {
    out = new Uint8Array(await pack(raw, { level: 5 }) as any)
    kept.set('Content-Encoding', 'gzip')
  }
  kept.set('Content-Length', String(out.byteLength))
  c.res = undefined // sinon Hono recopie les anciens en-têtes sur la nouvelle réponse
  c.res = new Response(out as BodyInit, { status, headers: kept })
})
