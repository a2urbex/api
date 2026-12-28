import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

import dao from 'dao'
import { invalidateRoles, PENDING } from 'service/roles'
import utils from '@core/utils'
import config from 'config'
import userService from 'service/user'
import mailService from 'service/mail'
import { authMiddleware } from 'service/middleware'
import { logActivity } from 'service/activity'

const user = new Hono<{ Bindings: Bindings; Variables: Variables }>()
user.use('*', authMiddleware)

user.get('/', async (c) => {
  const isAdmin = utils.isAdmin(c.get('user'))
  const users = await dao.user.getAll()

  // Non-admin : seulement le profil public (jamais l'email, les rôles ni l'état du compte)
  // les comptes refusés ne sont visibles que des admins
  const formattedUsers = users.filter((u: any) => isAdmin || Number(u.pending) !== PENDING.REJECTED).map(({ last_active_at, email, ...user }: any) => {
    const roles = JSON.parse(user.roles)
    const pending = Number(user.pending)
    const base = userService.formatUser(user)
    if (!isAdmin) return { id: base.id, username: base.username, image: base.image }
    return { ...base, email, roles, pending, lastActiveAt: last_active_at }
  })

  return c.json(formattedUsers)
})

const safeRoles = (r: unknown) => {
  try {
    return typeof r === 'string' ? JSON.parse(r) : r
  } catch {
    return r
  }
}

user.put('/:id/roles', async (c) => {
  const currentUser = c.get('user')

  if (!utils.isAdmin(currentUser)) {
    throw new HTTPException(403, { message: 'Only administrators can update user roles' })
  }

  const encryptedId = c.req.param('id')
  const userId = parseInt(utils.decrypt(encryptedId, 'user'))
  const { roles } = await c.req.json()

  if (!Array.isArray(roles)) {
    throw new HTTPException(400, { message: 'Roles must be an array' })
  }

  const before = await dao.user.get(userId)
  await dao.user.updateRoles(userId, roles)
  invalidateRoles(userId)
  logActivity(c, currentUser.id, 'admin_roles', { type: 'user', id: userId, label: before?.username }, { from: safeRoles(before?.roles), to: roles })
  return c.json({ message: 'User roles updated successfully' })
})

user.put('/:id/approve', async (c) => {
  const currentUser = c.get('user')

  if (!utils.isAdmin(currentUser)) {
    throw new HTTPException(403, { message: 'Only administrators can approve users' })
  }

  const encryptedId = c.req.param('id')
  const userId = parseInt(utils.decrypt(encryptedId, 'user'))
  const { roles } = await c.req.json()

  if (!Array.isArray(roles)) {
    throw new HTTPException(400, { message: 'Roles must be an array' })
  }

  const target = await dao.user.get(userId)
  if (!target) throw new HTTPException(404, { message: 'User not found' })

  await dao.user.updateRoles(userId, roles)
  invalidateRoles(userId)
  await dao.user.updatePending(userId, PENDING.APPROVED)
  invalidateRoles(userId)
  await mailService.accessGranted(target.email, target.username, config.frontUrl)
  logActivity(c, currentUser.id, 'admin_approve', { type: 'user', id: userId, label: target.username }, { roles })

  return c.json({ message: 'User approved' })
})

user.put('/:id/pending', async (c) => {
  const currentUser = c.get('user')

  if (!utils.isAdmin(currentUser)) {
    throw new HTTPException(403, { message: 'Only administrators can update pending status' })
  }

  const encryptedId = c.req.param('id')
  const userId = parseInt(utils.decrypt(encryptedId, 'user'))
  const { pending } = await c.req.json()

  if (!Object.values(PENDING).includes(pending)) {
    throw new HTTPException(400, { message: 'Pending must be 0, 1 or 2' })
  }
  if (pending === PENDING.REJECTED && userId === currentUser.id) {
    throw new HTTPException(400, { message: 'You cannot decline your own account' })
  }

  await dao.user.updatePending(userId, pending)
  invalidateRoles(userId)
  const action = pending === PENDING.REJECTED ? 'admin_reject' : pending === PENDING.WAITING ? 'admin_suspend' : 'admin_approve'
  logActivity(c, currentUser.id, action, { type: 'user', id: userId, label: (await dao.user.get(userId))?.username })
  return c.json({ message: 'User pending status updated successfully' })
})

user.delete('/:id', async (c) => {
  const currentUser = c.get('user')

  if (!utils.isAdmin(currentUser)) {
    throw new HTTPException(403, { message: 'Only administrators can delete users' })
  }

  const encryptedId = c.req.param('id')
  const userId = parseInt(utils.decrypt(encryptedId, 'user'))

  const target = await dao.user.get(userId)
  await dao.user.delete(userId)
  logActivity(c, currentUser.id, 'admin_user_delete', { type: 'user', id: userId, label: target?.username }, target?.email ? { email: target.email } : null)
  return c.json({ message: 'User deleted successfully' })
})

export default user 