import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

import dao from 'dao'
import utils from '@core/utils'

import { authMiddleware, favoriteMiddleware, optionalUser } from 'service/middleware'
import locationService from 'service/location'
import userService from 'service/user'
import { logActivity } from 'service/activity'

const favorite = new Hono<{ Bindings: Bindings; Variables: Variables }>()

/**
 * GET /favorite/:id
 * @description Get a favorite with it's location
 *
 * route @param {string} id - Favorite encoded id
 *
 * @returns {{name: string, count: number, list: Location[]}}
 */
favorite.get('/:id{[0-9a-z]{24,}}', async (c) => {
  const user: any = await optionalUser(c)
  const encryptedId = c.req.param('id')
  const id = parseInt(utils.decrypt(encryptedId, 'favorite'))

  const fav = await dao.favorite.get(id)
  const users = await dao.favorite.getUsers(id)

  let isPrivate = !users.includes(user?.id)
  if (isPrivate && fav?.share) isPrivate = false

  if (isPrivate) throw new HTTPException(403, { message: 'Favorite is private' })

  const data = await locationService.getLocations(user, { favoriteId: id, showInvalid: c.req.query('showInvalid') === '1' })
  return c.json({ name: fav.name, status: fav.status, ...data })
})

/**
 * Auth middleware to verify if the user is logged in for all routes below
 */
favorite.use(authMiddleware)

/**
 * GET /favorite/summary
 * @description Get user favorites summary
 *
 * @returns {Favorite[]}
 */
favorite.get('/summary', async (c) => {
  const user = c.get('user')

  const data = await dao.favorite.getList(user.id)
  const list = data
    .map((item: any) => {
      item.id = utils.encrypt(item.id.toString(), 'favorite')
      return item
    })
    .filter((item: any) => !item.disabled)

  return c.json(list)
})

/**
 * GET /favorite
 * @description Get user favorites
 *
 * @returns {Favorite[]}
 */
favorite.get('/', async (c) => {
  const user = c.get('user')

  const data = await dao.favorite.getList(user.id)
  const list: any = []

  for (let i = 0; i < data.length; i++) {
    const item = { ...data[i] }
    const users = await dao.favorite.getUsersInfo(item.id)
    item.users = userService.formatUsers(users)
    item.id = utils.encrypt(item.id.toString(), 'favorite')
    list.push(item)
  }

  return c.json(list)
})

/**
 * POST /favorite
 * @description Create favorite with location (optional)
 *
 * body @param {string} name - Favorite name
 * body @param {string} locationId - Optional - Location encoded id
 *
 * @returns {{id: string}}
 */
favorite.post('/', async (c) => {
  const user = c.get('user')
  const { name, locationId } = await c.req.json()
  let locId = 0

  if (locationId) {
    locId = parseInt(utils.decrypt(locationId, 'location'))
    await locationService.hasAccess(locId, user)
  }

  const add = await dao.favorite.add(name)
  await dao.favorite.addUser(add.insertId, user.id)
  if (locId > 0) await dao.favorite.addLocation(add.insertId, locId)
  logActivity(c, user.id, 'list_create', { type: 'list', id: add.insertId, label: name })

  return c.json({ id: utils.encrypt(add.insertId.toString(), 'favorite') })
})

/**
 * PUT /favorite/:id/location/:locationId
 * @description Toggle favorite location
 *
 * route @param {string} id - Favorite encoded id
 * route @param {string} locationId - Location encoded id
 */
favorite.put('/:id/location/:locationId', favoriteMiddleware, async (c) => {
  const user = c.get('user')
  const id = c.get('id')

  const encryptedLocationId = c.req.param('locationId')
  const locId = parseInt(utils.decrypt(encryptedLocationId, 'location'))

  await locationService.hasAccess(locId, user)

  const has = await dao.favorite.hasLocation(id, locId)
  if (has) await dao.favorite.deleteLocation(id, locId)
  else await dao.favorite.addLocation(id, locId)
  const [fav, loc] = await Promise.all([dao.favorite.get(id), dao.location.getRaw(locId)])
  logActivity(c, user.id, has ? 'list_remove' : 'list_add', { type: 'location', id: locId, label: loc?.name }, { list: fav?.name })

  return c.json({})
})

/**
 * POST /favorite/:id/locations
 * @description Add many locations to a list at once (zone results)
 *
 * body @param {string[]} ids - Location encoded ids
 */
favorite.post('/:id/locations', favoriteMiddleware, async (c) => {
  const user = c.get('user')
  const id = c.get('id')
  const { ids } = await c.req.json()
  if (!Array.isArray(ids) || ids.length > 5000) throw new HTTPException(400, { message: 'Invalid ids' })

  const decoded = ids.map((e: string) => parseInt(utils.decrypt(e, 'location'))).filter(Number.isFinite)
  // seuls les points visibles par l'utilisateur (mêmes règles que la carte)
  const locationIds = await locationService.filterAccessible(decoded, user)
  const added = await dao.favorite.addLocations(id, locationIds)
  const fav = await dao.favorite.get(id)
  logActivity(c, user.id, 'list_add_many', { type: 'list', id, label: fav?.name }, { count: Number(added) || locationIds.length })
  return c.json({ added })
})

/**
 * DELETE /favorite/:id
 * @description Delete favorite
 *
 * body @param {string} id - Favorite encoded id
 */
favorite.delete('/:id', favoriteMiddleware, async (c) => {
  const user = c.get('user')
  const id = c.get('id')

  const users = await dao.favorite.getUsers(id)

  const fav = await dao.favorite.get(id)
  if (fav.master) throw new HTTPException(403, { message: "Master favorite can't be deleted" })

  await dao.favorite.deleteUser(id, user.id)

  if (users.length === 1) {
    await dao.favorite.deleteLocations(id)
    await dao.favorite.delete(id)
  }
  logActivity(c, user.id, users.length === 1 ? 'list_delete' : 'list_leave', { type: 'list', id, label: fav.name })

  return c.json({})
})

/**
 * PUT /favorite/:id/disable
 * @description Toggle favorite from summary
 *
 * body @param {string} id - Favorite encoded id
 */
favorite.put('/:id/disable', favoriteMiddleware, async (c) => {
  const id = c.get('id')

  const fav = await dao.favorite.get(id)
  if (fav.master) throw new HTTPException(403, { message: "Master favorite can't be disabled" })

  await dao.favorite.disable(id, !fav.disabled)

  return c.json({})
})

/**
 * PUT /favorite/:id/share
 * @description Toggle favorite share
 *
 * body @param {string} id - Favorite encoded id
 */
favorite.put('/:id/share', favoriteMiddleware, async (c) => {
  const id = c.get('id')
  const user = c.get('user')

  const fav = await dao.favorite.get(id)
  if (fav.master) throw new HTTPException(403, { message: "Master favorite can't be shared" })

  await dao.favorite.share(id, !fav.share)
  logActivity(c, user.id, fav.share ? 'list_unshare' : 'list_share', { type: 'list', id, label: fav.name })

  return c.json({})
})

/**
 * GET /favorite/:id/search
 * @description Search for users who are not in favorite
 *
 * body @param {string} id - Favorite encoded id
 */
favorite.get('/:id/search', favoriteMiddleware, async (c) => {
  const user = c.get('user')
  const id = c.get('id')

  const string = c.req.queries('string')
  const str = string ? string[0] : ''

  const users = await dao.favorite.getUsers(id)
  const friends = await dao.friend.getUserFriends(user.id)

  const usersId = friends.filter((id: number) => !users.includes(id))
  const list = await dao.user.getFavoriteSearch(usersId, str)

  return c.json(userService.formatUsers(list))
})

/**
 * PUT /favorite/:id/user/:userId
 * @description Add user to favorite
 *
 * body @param {string} id - Favorite encoded id
 * body @param {string} userId - User encoded id
 */
favorite.put('/:id/user/:userId', favoriteMiddleware, async (c) => {
  const user = c.get('user')
  const id = c.get('id')

  const encryptedUserId = c.req.param('userId')
  const usrId = parseInt(utils.decrypt(encryptedUserId, 'user'))

  // uniquement un ami (demande acceptée) de l'utilisateur
  if (!Number.isFinite(usrId) || (await dao.friend.isFriend(user.id, usrId)) !== 'friend')
    throw new HTTPException(403, { message: 'User is not a friend' })

  const users = await dao.favorite.getUsers(id)
  if (users.includes(usrId)) throw new HTTPException(400, { message: 'User already in favorite' })

  await dao.favorite.addUser(id, usrId)
  const [fav, invited] = await Promise.all([dao.favorite.get(id), dao.user.get(usrId)])
  logActivity(c, user.id, 'list_invite', { type: 'user', id: usrId, label: invited?.username }, { list: fav?.name })

  return c.json({})
})

export default favorite
