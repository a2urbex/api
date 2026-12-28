import { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import jwt from 'jsonwebtoken'

import config from 'config'
import utils from '@core/utils'
import dao from 'dao'
import { currentSession } from 'service/roles'
import { consumeTicket } from 'service/streamTicket'
import { trackSession, isSessionKnown } from 'service/activity'

// Dernière activité : au plus une écriture par personne et par minute
const ACTIVE_TTL = 60000
const lastTouch = new Map<number, number>()
const touchActive = (userId: number) => {
  const now = Date.now()
  if (now - (lastTouch.get(userId) || 0) < ACTIVE_TTL) return
  lastTouch.set(userId, now)
  dao.user.touchActive(userId).catch(() => {})
}

// Bun 1.1 perd le corps d'une requête qu'on ne lit qu'après une attente (ici, la session relue en base) :
// la requête reste alors figée, sans erreur. On le lit donc d'abord ; Hono le garde pour la route.
const readBody = async (c: Context) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return
  const form = /multipart\/form-data|x-www-form-urlencoded/i.test(c.req.header('content-type') || '')
  // corps illisible : c'est la route qui répond
  await (form ? c.req.formData() : c.req.text()).catch(() => {})
}

// AUTH
const authMiddleware = createMiddleware(async (c, next) => {
  const user: any = getUser(c, true)
  await readBody(c)
  const session = await currentSession(user.id)
  // jeton émis avant le dernier changement de mot de passe : session révoquée
  if ((user.tv || 0) !== session.tv) throw new HTTPException(401, { message: 'Session expired' })
  user.roles = session.roles
  c.set('user', user)
  // retour après 30 min sans activité : « a ouvert l'app » dans le journal (lu avant la mise à jour de last_active_at)
  if (isSessionKnown(user.id)) trackSession(c, user.id, null)
  else trackSession(c, user.id, (await dao.user.getLastActive(user.id).catch(() => null))?.last_active_at ?? null)
  touchActive(user.id)

  return next()
})

const getUser = (c: Context, error = false) => {
  const headers = c.req.header()
  const auth = headers.authorization?.split(' ')
  const token = auth?.[1]

  if (!token) {
    if (!error) return null
    throw new HTTPException(401, { message: 'Invalid headers' })
  }

  try {
    const data = jwt.verify(token, config.jwtSecret, { clockTolerance: 10 })
    return { id: data.id, email: data.email, roles: data.roles, tv: data.tv, exp: data.exp }
  } catch (e) {
    if (!error) return null
    throw new HTTPException(401, { message: 'Invalid token' })
  }
}

// Routes publiques : l'utilisateur si sa session est encore valable (rôles relus en base), sinon null (visiteur)
const optionalUser = async (c: Context) => {
  const user: any = getUser(c)
  if (!user) return null
  const session = await currentSession(user.id).catch((e) => {
    // session refusée = visiteur ; une panne de base reste une erreur
    if (e instanceof HTTPException && e.status === 401) return null
    throw e
  })
  if (!session || (user.tv || 0) !== session.tv) return null
  return { ...user, roles: session.roles }
}

// LOCATION
const locationMiddleware = createMiddleware(async (c, next) => {
  const user = c.get('user')
  const encryptedId = c.req.param('id') || ''
  const id = parseInt(utils.decrypt(encryptedId, 'location'))

  const loc = await dao.location.getUser(id)
  if (!utils.isAdmin(user) && loc?.user_id !== user.id) throw new HTTPException(403, { message: 'User unauthorized' })

  c.set('id', id)
  return next()
})

// FAVORITE
const favoriteMiddleware = createMiddleware(async (c, next) => {
  const user = c.get('user')
  const encryptedId = c.req.param('id') || ''
  const id = parseInt(utils.decrypt(encryptedId, 'favorite'))

  const users = await dao.favorite.getUsers(id)
  if (!users.includes(user.id)) throw new HTTPException(403, { message: 'User unauthorized' })

  c.set('id', id)
  return next()
})

// ADMIN
const adminMiddleware = createMiddleware(async (c, next) => {
  const user = c.get('user')
  if (!user || !utils.isAdmin(user)) throw new HTTPException(403, { message: 'Admin only' })
  return next()
})

// Flux SSE : EventSource ne peut pas envoyer d'en-tête, on accepte un ticket à usage unique (?ticket=)
const ticketMiddleware = createMiddleware(async (c, next) => {
  const t = consumeTicket(c.req.query('ticket'))
  if (!t) throw new HTTPException(401, { message: 'Invalid ticket' })
  const session = await currentSession(t.userId)
  if (t.tv !== session.tv) throw new HTTPException(401, { message: 'Session expired' })
  c.set('user', { id: t.userId, email: t.email, roles: session.roles })
  return next()
})

export {
  authMiddleware,
  ticketMiddleware,
  adminMiddleware,
  getUser,
  optionalUser,
  locationMiddleware,
  favoriteMiddleware,
}
