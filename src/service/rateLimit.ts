import { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import { getConnInfo } from 'hono/bun'

// Limite de tentatives en mémoire (une seule instance d'API) : fenêtre glissante par clé.
// Clés par IP et, quand il y en a un, par email : changer d'IP ne permet pas d'attaquer un même compte sans fin.
const hits = new Map<string, number[]>()

// Nettoyage des clés expirées toutes les 10 minutes
setInterval(() => {
  const now = Date.now()
  for (const [key, list] of hits) if (!list.length || now - list[list.length - 1] > 3600_000) hits.delete(key)
}, 600_000).unref?.()

// Derrière nginx, l'IP réelle arrive dans X-Real-IP / X-Forwarded-For ; sinon l'adresse de la connexion
export const clientIp = (c: Context) => {
  const fwd = c.req.header('x-real-ip') || c.req.header('x-forwarded-for')?.split(',')[0]
  if (fwd) return fwd.trim()
  try {
    return getConnInfo(c).remote.address || 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Compte un essai ; lève 429 si `max` essais ont déjà eu lieu dans les `windowMs` dernières ms. */
export const hit = (key: string, max: number, windowMs: number) => {
  const now = Date.now()
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs)
  if (list.length >= max) {
    const retry = Math.ceil((windowMs - (now - list[0])) / 1000)
    hits.set(key, list)
    throw new HTTPException(429, { message: 'Too many attempts, try again later', res: new Response('Too many attempts, try again later', { status: 429, headers: { 'Retry-After': String(retry) } }) })
  }
  list.push(now)
  hits.set(key, list)
}

/** Rend le dernier essai compté (action qui a échoué de notre fait : elle ne doit pas consommer le quota). */
export const refund = (key: string) => {
  const list = hits.get(key)
  if (list?.length) list.pop()
}

/** Limite par IP pour toute une route. */
export const limitByIp = (name: string, max: number, windowMs: number) =>
  createMiddleware(async (c, next) => {
    hit(`${name}:ip:${clientIp(c)}`, max, windowMs)
    return next()
  })

/** Limite par email (en plus de l'IP), à appeler dans la route une fois l'email lu. */
export const limitByEmail = (name: string, email: string, max: number, windowMs: number) =>
  hit(`${name}:email:${email.trim().toLowerCase()}`, max, windowMs)
