import { Context } from 'hono'

import dao from 'dao'
import { clientIp } from 'service/rateLimit'

// Journal d'activité : une ligne par action, écrite sans bloquer la réponse.
// Une erreur d'écriture (ex. migration pas encore passée) ne casse jamais la route : avertissement unique.
export type Target = { type: 'location' | 'user' | 'list' | 'note' | 'backup' | 'job' | 'request'; id?: number | null; label?: string | null }

let warned = false

export const logActivity = (c: Context | null, userId: number | null, action: string, target?: Target | null, meta?: Record<string, unknown> | null) => {
  let ip: string | null = null
  try {
    ip = c ? clientIp(c) : null
  } catch {
    ip = null
  }
  const metaJson = meta && Object.keys(meta).length ? JSON.stringify(meta).slice(0, 2000) : null
  dao.activity
    .add(userId, action, target?.type ?? null, target?.id ?? null, target?.label ? String(target.label).slice(0, 255) : null, metaJson, ip)
    .catch((e: any) => {
      if (!warned) console.warn(`[activity] not recorded (${e?.code || e?.message}). Run migrations/2026-12-29_activity_log.sql`)
      warned = true
    })
}

// Ouverture de l'app : une ligne « session » quand quelqu'un revient après SESSION_GAP sans activité.
// (avec « rester connecté » une session dure 90 jours : sans ça, le fil ne montrerait presque aucune connexion)
const SESSION_GAP = 30 * 60_000
const lastSeen = new Map<number, number>()

export const trackSession = (c: Context, userId: number, previousActiveAt: Date | null) => {
  const now = Date.now()
  const known = lastSeen.get(userId)
  lastSeen.set(userId, now)
  const prev = known ?? (previousActiveAt ? new Date(previousActiveAt).getTime() : 0)
  if (now - prev >= SESSION_GAP) logActivity(c, userId, 'session')
}

// Connexion explicite : déjà journalisée en « login », pas de « session » juste derrière
export const markSession = (userId: number) => lastSeen.set(userId, Date.now())

export const isSessionKnown = (userId: number) => {
  const t = lastSeen.get(userId)
  return !!t && Date.now() - t < SESSION_GAP
}

export const pruneActivity = async () => {
  const days = Math.max(30, Number(process.env.ACTIVITY_KEEP_DAYS) || 365)
  const res: any = await dao.activity.prune(days)
  console.log(`[activity] pruned ${res?.affectedRows ?? 0} rows older than ${days} days`)
  // erreurs de l'app : résolues depuis 30 jours ou plus vues depuis 90 jours
  const errors: any = await dao.clientError.prune().catch(() => null)
  if (errors?.affectedRows) console.log(`[client-error] pruned ${errors.affectedRows} rows`)
}
