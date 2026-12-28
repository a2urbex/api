import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import bcrypt from 'bcrypt'

import utils from '@core/utils'
import config from 'config'
import dao from 'dao'
import mailService from 'service/mail'
import { randomBytes } from 'node:crypto'
import { createJwt } from 'service/session'
import { limitByIp, limitByEmail } from 'service/rateLimit'

const MIN15 = 15 * 60 * 1000
const HOUR = 60 * 60 * 1000
import { invalidateRoles, PENDING } from 'service/roles'
import { logActivity, markSession } from 'service/activity'
import { noteLoginFailure } from 'service/security'

// Les champs attendus sont du texte : un objet ou un tableau est refusé avant d'atteindre la base
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length < 512

const auth = new Hono<{ Bindings: Bindings; Variables: Variables }>()


/**
 * POST /auth/login
 * @description User login
 *
 * body @param {string} email - Email
 * body @param {string} password - Password
 * body @param {boolean} keepMeLoggedIn - Stay connected
 *
 * @returns {{token: string}}
 */
// connexion : 30 essais / 15 min par IP, 8 par compte
auth.post('/login', limitByIp('login', 30, MIN15), async (c) => {
  const { email, password, keepMeLoggedIn } = await c.req.json()
  if (!isStr(email) || !isStr(password)) throw new HTTPException(400, { message: 'Invalid request' })
  limitByEmail('login', email, 8, MIN15)

  const exist = await dao.user.exist(email)
  if (!exist) {
    logActivity(c, null, 'login_failed', null, { email: email.trim().slice(0, 180), why: 'unknown email' })
    noteLoginFailure(c, email)
    throw new HTTPException(404, { message: "User doesn't exist" })
  }
  if (exist.old) return c.json({ old: true })

  const match = await bcrypt.compare(config.password.secret + password, exist.password)
  if (!match) {
    logActivity(c, exist.id, 'login_failed', null, { why: 'wrong password' })
    noteLoginFailure(c, email)
    throw new HTTPException(403, { message: 'Invalid password.' })
  }

  // vérifié après le mot de passe : le refus n'est révélé qu'au titulaire du compte
  if (Number(exist.pending) === PENDING.REJECTED) {
    logActivity(c, exist.id, 'login_failed', null, { why: 'access declined' })
    throw new HTTPException(403, { message: 'Your access request was declined.' })
  }

  logActivity(c, exist.id, 'login', null, keepMeLoggedIn ? { keep: true } : null)
  markSession(exist.id)
  const { token_version } = (await dao.user.getTokenVersion(exist.id)) || {}
  return c.json({ token: createJwt(exist.id, email, JSON.parse(exist.roles), keepMeLoggedIn ? 3600 * 24 * 90 : 3600, Number(token_version) || 0) })
})

/**
 * POST /auth/register
 * @description User register
 *
 * body @param {string} email - Email
 * body @param {string} password - Password
 * body @param {string} username - Username
 *
 * @returns {{token: string}}
 */
// inscription : 5 / heure par IP
auth.post('/register', limitByIp('register', 5, HOUR), async (c) => {
  const { email, password, username } = await c.req.json()
  if (!isStr(email) || !isStr(password) || !isStr(username)) throw new HTTPException(400, { message: 'Invalid request' })

  const verify1 = utils.validator.email(email)
  if (!verify1) throw new HTTPException(400, { message: 'Invalid email' })

  const verify2 = utils.validator.password(password)
  if (!verify2) throw new HTTPException(400, { message: 'Invalid password' })

  const exist = await dao.user.exist(email)
  if (exist) throw new HTTPException(409, { message: 'User already exist' })

  const hash = await bcrypt.hash(config.password.secret + password, config.password.salt)
  const add = await dao.user.add(email, hash, username, ['ROLE_USER'])

  const addFavorite = await dao.favorite.add('like', true)
  await dao.favorite.addUser(addFavorite.insertId, add.insertId)

  logActivity(c, add.insertId, 'register', null, null)
  markSession(add.insertId)
  return c.json({ token: createJwt(add.insertId, email) })
})

/**
 * POST /auth/password/forgot
 * @description Send password reset email
 *
 * body @param {string} email - Email
 */
// mot de passe oublié : 10 / heure par IP, 3 emails / heure par adresse (évite d'inonder une boîte)
auth.post('/password/forgot', limitByIp('forgot', 10, HOUR), async (c) => {
  const { email } = await c.req.json()
  if (!isStr(email)) throw new HTTPException(400, { message: 'Invalid request' })
  limitByEmail('forgot', email, 3, HOUR)

  const exist = await dao.user.exist(email)
  if (!exist) throw new HTTPException(404, { message: "User doesn't exist" })

  // jeton imprévisible (Math.random ne l'est pas)
  const token = randomBytes(24).toString('hex')
  const date = new Date()
  date.setDate(date.getDate() + 1)

  await dao.token.add('password_reset', token, date, exist.id)

  const url = `${config.forgotPasswordUrl}/${token}`
  await mailService.resetPassword(exist.email, exist.username, url)
  logActivity(c, exist.id, 'password_forgot')

  return c.json({})
})

/**
 * POST /auth/password/forgot
 * @description Reset user password
 *
 * body @param {string} token - Token
 * body @param {string} password - Password
 */
// réinitialisation : 10 essais / 15 min par IP (deviner un jeton)
auth.post('/password/reset', limitByIp('reset', 10, MIN15), async (c) => {
  const { token, password } = await c.req.json()
  if (!isStr(token) || !isStr(password)) throw new HTTPException(400, { message: 'Invalid request' })

  const verify = utils.validator.password(password)
  if (!verify) throw new HTTPException(400, { message: 'Invalid password' })

  const get = await dao.token.get('password_reset', token)
  if (!get) throw new HTTPException(404, { message: 'Invalid token' })

  const hash = await bcrypt.hash(config.password.secret + password, config.password.salt)
  await dao.user.updatePassword(get.user_id, hash)
  invalidateRoles(get.user_id)

  await dao.token.delete(get.id)
  logActivity(c, get.user_id, 'password_reset')

  return c.json({})
})

export default auth
