import { HTTPException } from 'hono/http-exception'
import dao from 'dao'

// Roles are read from the DB (not the JWT) so an admin change applies without re-login.
// Small TTL cache keeps it to ~1 query per user every 15 s.
const TTL = 15000
const cache = new Map<number, { roles: string[]; tv: number; at: number }>()

// user.pending : 0 approuvé · 1 en attente · 2 refusé (connexion bloquée, réversible en approuvant)
export const PENDING = { APPROVED: 0, WAITING: 1, REJECTED: 2 }

const parse = (roles: any): string[] => {
  if (Array.isArray(roles)) return roles
  try {
    return JSON.parse(roles) || []
  } catch {
    return []
  }
}

// Rôles et version de session lus ensemble (une seule requête, même cache)
export const currentSession = async (userId: number): Promise<{ roles: string[]; tv: number }> => {
  const hit = cache.get(userId)
  if (hit && Date.now() - hit.at < TTL) return hit
  const row = await dao.user.getRoles(userId)
  if (!row) throw new HTTPException(401, { message: 'Unknown user' })
  // demande d'accès refusée : plus aucune session
  if (Number(row.pending) === PENDING.REJECTED) throw new HTTPException(401, { message: 'Session expired' })
  const entry = { roles: parse(row.roles), tv: Number(row.token_version) || 0, at: Date.now() }
  cache.set(userId, entry)
  return entry
}

export const currentRoles = async (userId: number): Promise<string[]> => (await currentSession(userId)).roles

// À appeler après un changement de rôles ou de mot de passe (sinon le cache garde l'ancienne valeur 15 s)
export const invalidateRoles = (userId: number) => cache.delete(userId)
