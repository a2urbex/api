import { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import jwt from 'jsonwebtoken'

import config from 'config'
import utils from '@core/utils'
import dao from 'dao'
import { currentSession } from 'service/roles'

// Dernière activité : au plus une écriture par personne et par minute
const ACTIVE_TTL = 60000
const lastTouch = new Map<number, number>()
const touchActive = (userId: number) => {
  const now = Date.now()
  if (now - (lastTouch.get(userId) || 0) < ACTIVE_TTL) return
  lastTouch.set(userId, now)
  dao.user.touchActive(userId).catch(() => {})
}

// AUTH
const authMiddleware = createMiddleware(async (c, next) => {
  const user: any = getUser(c, true)
  const session = await currentSession(user.id)
  // jeton émis avant le dernier changement de mot de passe : session révoquée
  if ((user.tv || 0) !== session.tv) throw new HTTPException(401, { message: 'Session expired' })
  user.roles = session.roles
  c.set('user', user)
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

// Like authMiddleware but also accepts ?token=... — required because
// EventSource cannot set custom headers.
const authQueryMiddleware = createMiddleware(async (c, next) => {
  const headerToken = c.req.header('authorization')?.split(' ')?.[1]
  const queryToken = c.req.query('token')
  const token = headerToken || queryToken

  if (!token) throw new HTTPException(401, { message: 'Invalid headers' })

  try {
    const data: any = jwt.verify(token, config.jwtSecret, { clockTolerance: 10 })
    c.set('user', { id: data.id, email: data.email, roles: data.roles, tv: data.tv })
  } catch (e) {
    throw new HTTPException(401, { message: 'Invalid token' })
  }
  const user: any = c.get('user')
  const session = await currentSession(user.id)
  if ((user.tv || 0) !== session.tv) throw new HTTPException(401, { message: 'Session expired' })
  user.roles = session.roles
  return next()
})

export {
  authMiddleware,
  authQueryMiddleware,
  adminMiddleware,
  getUser,
  locationMiddleware,
  favoriteMiddleware,
}
