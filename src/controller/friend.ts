import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

import utils from '@core/utils'
import dao from 'dao'
import { PENDING } from 'service/roles'

import { authMiddleware } from 'service/middleware'
import userService from 'service/user'
import { logActivity } from 'service/activity'

const friend = new Hono<{ Bindings: Bindings; Variables: Variables }>()

/**
 * Auth middleware to verify if the user is logged in for all routes below
 */
friend.use(authMiddleware)

/**
 * GET /friend
 * @description Get friends, pending friends and waiting approval friends
 *
 * @returns {{
 *  pending: Friend[]
 *  waiting: Friend[]
 *  friends: Friend[]
 * }}
 */
friend.get('/', async (c) => {
  const user = c.get('user')

  const pending = await dao.friend.getPendingUsers(user.id)
  const waiting = await dao.friend.getWaitingUsers(user.id)
  const friends = await dao.friend.getUsers(user.id)

  return c.json({
    pending: userService.formatUsers(pending),
    waiting: userService.formatUsers(waiting),
    friends: userService.formatUsers(friends),
  })
})

/**
 * GET /friend/search
 * @description Search for users who are not friends
 *
 * query @param {string} string - Optional - Search string
 *
 * @returns {Friend[]}
 */
friend.get('/search', async (c) => {
  const user = c.get('user')
  const string = c.req.queries('string')
  const str = string ? string[0] : ''

  const users = await dao.friend.getUserFriends(user.id)
  const list = await dao.user.getFriendSearch([user.id, ...users], str)

  return c.json(userService.formatUsers(list))
})

/**
 * GET /friend/activity
 * @description Activité récente des amis acceptés : points ajoutés et statuts posés, du plus récent au plus ancien.
 * Les amis qui masquent leur activité (hide_activity) n'apparaissent pas. Un point n'est listé
 * que si le lecteur peut le voir (mêmes règles que la carte : superuser = tout, sinon ses points et ceux de ses amis).
 *
 * query @param {string} before - Optional - ISO date, curseur (événements strictement antérieurs)
 * query @param {number} limit - Optional - 30 par défaut, 50 max
 *
 * @returns {{ list: FriendActivity[], next: string | null }}
 */
friend.get('/activity', async (c) => {
  const user = c.get('user')
  const beforeRaw = c.req.query('before')
  const before = beforeRaw ? new Date(beforeRaw) : new Date()
  if (isNaN(before.getTime())) throw new HTTPException(400, { message: 'Invalid date' })
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '30') || 30, 1), 50)

  const active = await dao.friend.getActiveFriends(user.id)
  const scope = utils.isSuperUser(user) ? null : [user.id, ...(await dao.friend.getUserFriends(user.id))]
  const rows = await dao.friend.getActivity(active, scope, before, limit)

  const list = rows.map((r: any) => ({
    type: r.type,
    date: r.date,
    friend: {
      id: utils.encrypt(r.friendId.toString(), 'user'),
      username: r.friendUsername,
      image: utils.getImageUrl(r.friendImage),
    },
    spot: {
      id: utils.encrypt(r.locationId.toString(), 'location'),
      name: r.locationName,
      image: utils.getImageUrl(r.locationImage),
      categoryIcon: r.categoryIcon ?? null,
      ...(r.type === 'status' ? { status: r.status, rating: r.rating, invalidReason: r.reason, danger: !!r.danger } : {}),
    },
  }))

  const next = list.length === limit ? new Date(list[list.length - 1].date).toISOString() : null
  return c.json({ list, next })
})

/**
 * POST /friend/:id
 * @description Make friend request
 *
 * route @param {id} string - User id
 *
 * @returns {{ friend: boolean }}
 */
friend.post('/:id', async (c) => {
  const user = c.get('user')
  const encryptedId = c.req.param('id')
  const friendId = parseInt(utils.decrypt(encryptedId, 'user'))

  const isFriend = await dao.friend.isFriend(user.id, friendId)
  if (isFriend === 'friend') throw new HTTPException(409, { message: 'Already friend' })
  if (isFriend === 'pending') throw new HTTPException(409, { message: 'Pending request already exist' })

  const target = await dao.user.get(friendId)
  if (!target || Number(target.pending) === PENDING.REJECTED) throw new HTTPException(404, { message: 'User not found' })

  const isFriend2 = await dao.friend.isFriend(friendId, user.id)
  if (isFriend2 === 'pending') await dao.friend.enableFriend(friendId, user.id)

  await dao.friend.addFriend(user.id, friendId, isFriend2 !== 'pending')
  logActivity(c, user.id, isFriend2 === 'pending' ? 'friend_accept' : 'friend_request', { type: 'user', id: friendId, label: target.username })

  return c.json({ friend: isFriend2 === 'pending' })
})

/**
 * DELETE /friend/:id
 * @description Delete friend
 *
 * route @param {id} string - User id
 */
friend.delete('/:id', async (c) => {
  const user = c.get('user')
  const encryptedId = c.req.param('id')
  const friendId = parseInt(utils.decrypt(encryptedId, 'user'))

  const isFriend = await dao.friend.isFriend(user.id, friendId)
  if (isFriend !== 'friend') throw new HTTPException(404, { message: 'Not friend' })

  await dao.friend.deleteFriend(user.id, friendId)
  await dao.friend.deleteFriend(friendId, user.id)
  logActivity(c, user.id, 'friend_remove', { type: 'user', id: friendId, label: (await dao.user.get(friendId))?.username })

  return c.json({})
})

/**
 * PUT /friend/:id/cancel
 * @description Cancel friend request
 *
 * route @param {id} string - User id
 */
friend.put('/:id/cancel', async (c) => {
  const user = c.get('user')
  const encryptedId = c.req.param('id')
  const friendId = parseInt(utils.decrypt(encryptedId, 'user'))

  const isFriend = await dao.friend.isFriend(user.id, friendId)
  if (isFriend !== 'pending') throw new HTTPException(404, { message: 'No pending request' })

  await dao.friend.deleteFriend(user.id, friendId)
  logActivity(c, user.id, 'friend_cancel', { type: 'user', id: friendId, label: (await dao.user.get(friendId))?.username })

  return c.json({})
})

/**
 * PUT /friend/:id/accept
 * @description Accept friend request
 *
 * route @param {id} string - User id
 */
friend.put('/:id/accept', async (c) => {
  const user = c.get('user')
  const encryptedId = c.req.param('id')
  const friendId = parseInt(utils.decrypt(encryptedId, 'user'))

  const isFriend = await dao.friend.isFriend(friendId, user.id)
  if (isFriend !== 'pending') throw new HTTPException(404, { message: 'No pending request' })

  await dao.friend.enableFriend(friendId, user.id)
  await dao.friend.addFriend(user.id, friendId, false)
  logActivity(c, user.id, 'friend_accept', { type: 'user', id: friendId, label: (await dao.user.get(friendId))?.username })

  return c.json({})
})

/**
 * PUT /friend/:id/decline
 * @description Decline friend request
 *
 * route @param {id} string - User id
 */
friend.put('/:id/decline', async (c) => {
  const user = c.get('user')
  const encryptedId = c.req.param('id')
  const friendId = parseInt(utils.decrypt(encryptedId, 'user'))

  const isFriend = await dao.friend.isFriend(friendId, user.id)
  if (isFriend !== 'pending') throw new HTTPException(404, { message: 'No pending request' })

  await dao.friend.deleteFriend(friendId, user.id)
  logActivity(c, user.id, 'friend_decline', { type: 'user', id: friendId, label: (await dao.user.get(friendId))?.username })

  return c.json({})
})

export default friend
