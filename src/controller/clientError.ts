import { Hono } from 'hono'
import { createHash } from 'node:crypto'

import dao from 'dao'
import { getUser } from 'service/middleware'
import { limitByIp } from 'service/rateLimit'

const clientError = new Hono<{ Bindings: Bindings; Variables: Variables }>()

const MAX_BODY = 16 * 1024
const KINDS = ['error', 'rejection', 'vue', 'chunk']
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)

// Empreinte : type + message sans les parties variables (nombres, identifiants, noms de fichiers à hash)
const fingerprint = (kind: string, message: string, source: string | null) =>
  createHash('sha1')
    .update(`${kind}|${message.replace(/[0-9a-f]{8,}/gi, '#').replace(/\d+/g, '0')}|${(source || '').replace(/-[A-Za-z0-9_]{6,}\.js/g, '.js').replace(/:\d+(:\d+)?$/, '')}`)
    .digest('hex')

/**
 * POST /client-error
 * @description Report a JavaScript error from the app (public, session optional). Shown in Admin › App errors.
 * body @param {string} kind - error | rejection | vue | chunk
 * body @param {string} message
 * body @param {string} source - Optional - file:line:col
 * body @param {string} stack - Optional
 * body @param {string} url - Optional - page path
 * body @param {string} version - Optional - app version
 * body @param {boolean} standalone - Optional - installed PWA
 */
// 30 rapports / 10 min par adresse : une boucle d'erreurs ne doit pas remplir la table
clientError.post('/', limitByIp('client-error', 30, 10 * 60 * 1000), async (c) => {
  const raw = await c.req.text()
  if (raw.length > MAX_BODY) return c.json(null, 413)
  let body: any
  try {
    body = JSON.parse(raw)
  } catch {
    return c.json(null, 400)
  }
  const kind = KINDS.includes(body?.kind) ? body.kind : 'error'
  const message = str(body?.message, 500)
  if (!message) return c.json(null, 400)
  const source = str(body?.source, 300)
  let userId: number | null = null
  try {
    userId = (getUser(c) as any)?.id ?? null
  } catch {
    userId = null
  }
  await dao.clientError.upsert({
    fingerprint: fingerprint(kind, message, source),
    kind,
    message,
    source,
    stack: str(body?.stack, 4000),
    userId,
    url: str(body?.url, 300),
    ua: c.req.header('user-agent')?.slice(0, 300) || null,
    version: str(body?.version, 20),
    standalone: body?.standalone === true,
  })
  return c.body(null, 204)
})

export default clientError
