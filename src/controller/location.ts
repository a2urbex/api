import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

import dao from 'dao'
import utils from '@core/utils'
import config from 'config'

import { authMiddleware, optionalUser, locationMiddleware } from 'service/middleware'
import locationService from 'service/location'
import geocoderService from 'service/geocoder'
import { logActivity } from 'service/activity'
import { getRoute, parseRouteInput } from 'service/route'
import { hit } from 'service/rateLimit'

const location = new Hono<{ Bindings: Bindings; Variables: Variables }>()

/**
 * GET /location/:id
 * @description Get a location
 *
 * route @param {string} id - Location encoded id
 *
 * @returns {Location}
 */
location.get('/:id{[0-9a-z]{24,}}', async (c) => {
  // route publique : rôles relus en base (statut vu par un admin), session révoquée = visiteur
  const user: any = await optionalUser(c)
  const encryptedId = c.req.param('id')
  const id = parseInt(utils.decrypt(encryptedId, 'location'))

  const scope = await locationService.statusScope(user)
  const item = await dao.location.get(id, user?.id, scope)
  return c.json(locationService.formatLocation(item, scope))
})

let total: Promise<number>
let totalAt = 0

/**
 * GET /location/count
 * @description Public endpoint returning the total number of locations
 *
 * @returns {{ total: number }}
 */
location.get('/count', async (c) => {
  if (Date.now() - totalAt > 5 * 60_000) {
    totalAt = Date.now()
    total = dao.location.getCount({}).then((row: any) => row?.total ?? 0)
    total.catch(() => (totalAt = 0))
  }
  return c.json({ total: await total })
})

/**
 * Auth middleware to verify if the user is logged in for all routes below
 */
location.use(authMiddleware)

/**
 * GET /location/nearby
 * @description Spots already on the map close to a position (duplicate check before adding one).
 * Only spots the user can see (own + friends, all for a superuser).
 *
 * query @param {number} lat
 * query @param {number} lon
 * query @param {number} radius - Optional - metres, default 100, max 500
 * @returns {{ id: string, name: string, distance: number, image: string | null }[]}
 */
location.get('/nearby', async (c) => {
  const user = c.get('user')
  const lat = Number(c.req.query('lat'))
  const lon = Number(c.req.query('lon'))
  const radius = Math.min(500, Math.max(10, Number(c.req.query('radius')) || 100))
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new HTTPException(400, { message: 'Invalid position' })

  const dLat = radius / 111_320
  const dLon = radius / (111_320 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)))
  const owners = utils.isSuperUser(user) ? null : [user.id, ...(await dao.friend.getUserFriends(user.id))]
  const rows: any[] = (await dao.location.findVisibleNear(lat, lon, dLat, dLon, owners)) || []

  // distance à vol d'oiseau (haversine)
  const R = 6_371_000
  const rad = (d: number) => (d * Math.PI) / 180
  const dist = (a: number, b: number) => {
    const x = Math.sin(rad(a - lat) / 2) ** 2 + Math.cos(rad(lat)) * Math.cos(rad(a)) * Math.sin(rad(b - lon) / 2) ** 2
    return Math.round(2 * R * Math.asin(Math.sqrt(x)))
  }
  const list = rows
    .map((r) => ({ id: utils.encrypt(r.id.toString(), 'location'), name: r.name, distance: dist(Number(r.lat), Number(r.lon)), image: utils.getImageUrl(r.image) || null }))
    .filter((r) => r.distance <= radius)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
  return c.json(list)
})

/**
 * GET /location/filter
 * @description Get all filters for search
 *
 * @returns {LocationFilters}
 */
location.get('/filter', async (c) => {
  const user = c.get('user')
  const out: LocationFilters = {
    categories: {},
    countries: {},
  }

  const countryRaw = await dao.country.getList()
  countryRaw.forEach((item: any) => (out.countries[item.id] = item.name))

  const categoryRaw = await dao.category.getList()
  categoryRaw.forEach((item: any) => (out.categories[item.id] = item.name))

  if (utils.isSuperUser(user)) {
    out.sources = {}
    const sourceRaw = await dao.source.getList()
    sourceRaw.forEach((item: any) => (out.sources![item.name] = item.name))
  }

  return c.json(out)
})

/**
 * POST /location/p/:page
 * @description Get location list by page
 *
 * route @param {number} page - Location page number
 * body @param {string} string - Optional - Search string
 * body @param {number[]} categories - Optional - Categories ids
 * body @param {number[]} countries - Optional - Countries ids
 * body @param {string[]} sources - Optional - Sources names
 * body @param {string[]} excludedSources - Optional - Sources names to leave out
 * body @param {string[]} statuses - Optional - unvisited, valid, invalid
 * body @param {string[]} ratings - Optional - amazing, nice, meh, empty
 *
 * @returns {{count: number, list: Location[]}}
 */
location.post('/p/:page{[0-9]+}', async (c) => {
  const user = c.get('user')
  const page = parseInt(c.req.param('page'))
  // page 0 = pas de LIMIT dans la requête, donc toute la base d'un coup
  if (page < 1) throw new HTTPException(400, { message: 'Invalid page' })
  const { string, categories, countries, sources, excludedSources, showInvalid, statuses, ratings } = await c.req.json()

  const data = await locationService.getLocations(user, { string, categories, countries, sources, excludedSources, showInvalid, statuses, ratings, page })
  return c.json(data)
})

/**
 * POST /location/p/:page
 * @description Get map locations
 *
 * body @param {string} string - Optional - Search string
 * body @param {number[]} categories - Optional - Categories ids
 * body @param {number[]} countries - Optional - Countries ids
 * body @param {string[]} sources - Optional - Sources names
 *
 * @returns {{count: number, list: Location[]}}
 */
location.post('/map', async (c) => {
  const user = c.get('user')
  const { string, categories, countries, sources, excludedSources, showInvalid, statuses, ratings, dateFrom, dateTo, zone } = await c.req.json()

  // Garde-fou : jamais toute la base sur la carte. Sans pays ni zone dessinée, on ne renvoie rien.
  // La zone doit être valide : un simple `zone: {}` ne dispense pas du pays.
  const area = locationService.parseZone(zone)
  if (!(Array.isArray(countries) && countries.length) && !area) return c.json({ list: [], needsCountry: true })

  const filters = { string, categories, countries, sources, excludedSources, showInvalid, statuses, ratings, dateFrom, dateTo }
  const data = await locationService.getLocations(user, filters, false, area)
  return c.json(data)
})

/**
 * POST /location/world
 * @description Spots of the visible frame: counted groups plus the spots standing alone, or only real spots when it holds few of them.
 * Same filters as /map, countries optional.
 *
 * body @param {[number, number, number, number]} bbox - south, west, north, east
 * body @param {number} zoom - Map zoom, 0 to 19
 *
 * @returns {{count: number, cells?: {n: number, lat: number, lon: number}[], dots?: [lat: number, lon: number, n: number, icon?: string][], list: Location[]}}
 */
location.post('/world', async (c) => {
  const user = c.get('user')
  const { string, categories, countries, sources, excludedSources, showInvalid, statuses, ratings, dateFrom, dateTo, bbox, zoom } = await c.req.json()

  const frame = locationService.parseBbox(bbox)
  if (!frame || !Number.isInteger(zoom) || zoom < 0 || zoom > 19) throw new HTTPException(400, { message: 'Invalid request' })

  const filters = { string, categories, countries, sources, excludedSources, showInvalid, statuses, ratings, dateFrom, dateTo }
  return c.json(await locationService.getWorld(user, filters, frame, zoom))
})

/**
 * POST /location/route
 * @description Spots within a distance of the driving route between two places, in route order.
 * Same filters as /map, except countries: every country on the way is included.
 *
 * body @param {{ lat: number, lon: number }} from
 * body @param {{ lat: number, lon: number }} to
 * body @param {number} radiusKm - 1 to 50, straight-line distance to the route
 *
 * @returns {{count: number, truncated: boolean, route: { points: [number, number][], distanceM: number }, list: Location[]}}
 */
location.post('/route', async (c) => {
  const user = c.get('user')
  const body = await c.req.json().catch(() => null)
  const { from, to, radius } = parseRouteInput(body)
  hit(`route:search:${user.id}`, 60, 10 * 60_000)

  const { string, categories, sources, excludedSources, showInvalid, statuses, ratings, dateFrom, dateTo } = body
  const route = await getRoute(user.id, from, to)
  const data = await locationService.getAlongRoute(user, { string, categories, sources, excludedSources, showInvalid, statuses, ratings, dateFrom, dateTo }, route, radius)
  // jamais le départ ni l'arrivée
  console.log(`[route] user ${user.id}, radius ${radius / 1000} km, route ${Math.round(route.distance / 1000)} km, ${data.count} spots`)
  return c.json(data)
})

/**
 * POST /location/histogram
 * @description Weekly import counts for the date slider (same filters as /map, date range ignored)
 *
 * @returns {{week: string, total: number}[]}
 */
location.post('/histogram', async (c) => {
  const user = c.get('user')
  const { string, categories, countries, sources, excludedSources, showInvalid, statuses, ratings } = await c.req.json()
  // même statut visible que sur la carte, sinon la frise compte des points masqués
  const statusScope = await locationService.statusScope(user)
  const filters: SearchFilters = { statusScope, string, categories, countries, sources, excludedSources, showInvalid, statuses, ratings }

  if (!utils.isSuperUser(user)) {
    filters.users = [user.id, ...(await dao.friend.getUserFriends(user.id))]
    delete filters.sources
    delete filters.excludedSources
  }
  return c.json(await dao.location.getImportHistogram(filters))
})

/**
 * GET /location
 * @description Get user locations
 *
 * @returns {{count: number, list: Location[]}}
 */
location.get('/', async (c) => {
  const user = c.get('user')

  const data = await locationService.getLocations(user, {}, true)
  return c.json(data)
})

/**
 * POST /location
 * @description Add location
 *
 * formData @param {string} name - Name
 * formData @param {string} description - Description
 * formData @param {number} lat - Latitude
 * formData @param {number} lon - Longitude
 * formData @param {number} categoryId - Category id
 * formData @param {File} image - Optional - Image
 */
location.post('/', async (c) => {
  const user = c.get('user')
  const body: any = await c.req.parseBody()

  const country = await geocoderService.getCountry(body.lat, body.lon)

  let image: any = null
  if (body.image) image = await utils.saveImage(body.image, config.path.location)

  const added: any = await dao.location.add(body.name, body.description, image, body.lat, body.lon, body.categoryId, country?.id, user.id)

  logActivity(c, user.id, 'location_add', { type: 'location', id: added?.insertId ?? null, label: body.name }, country?.name ? { country: country.name } : null)
  return c.json({})
})

/**
 * PUT /location/:id
 * @description Edit location
 *
 * route @param {string} id - Location encoded id
 * formData @param {string} name - Name
 * formData @param {string} description - Description
 * formData @param {number} lat - Latitude
 * formData @param {number} lon - Longitude
 * formData @param {number} categoryId - Category Id
 * formData @param {File} image - Optional - Image
 */
location.put('/:id', locationMiddleware, async (c) => {
  const id = c.get('id')
  const user = c.get('user')
  const body: any = await c.req.parseBody()

  const loc = await dao.location.getRaw(id)

  let countryId = loc.country_id
  if (parseFloat(body.lat) !== loc.lat || parseFloat(body.lon) !== loc.lon) {
    const country = await geocoderService.getCountry(body.lat, body.lon)
    countryId = country?.id
  }

  const image = body.image ? await utils.saveImage(body.image, config.path.location) : loc.image

  // le formulaire n'envoie pas la description : absente = inchangée (vide = effacée)
  const description = body.description === undefined ? loc.description : body.description

  await dao.location.update(id, body.name, description, image, body.lat, body.lon, body.categoryId, countryId)
  if (body.image) await utils.deleteImage(loc.image)

  const changed = [
    body.name !== loc.name && 'name',
    (description || '') !== (loc.description || '') && 'description',
    (parseFloat(body.lat) !== loc.lat || parseFloat(body.lon) !== loc.lon) && 'position',
    String(body.categoryId) !== String(loc.category_id) && 'type',
    body.image && 'photo',
  ].filter(Boolean)
  logActivity(c, user.id, 'location_edit', { type: 'location', id, label: body.name || loc.name }, changed.length ? { changed } : null)
  return c.json({})
})

const RATINGS = ['amazing', 'nice', 'meh', 'empty']
// 'walled' n'est plus proposé mais reste accepté (anciens clients) ; 'bullshit' masque le point aussitôt
const REASONS = ['bullshit', 'walled', 'no_access', 'demolished', 'guarded', 'reused', 'not_found']

/**
 * POST /location/:id/visit
 * @description Field mode: record a visit status. Reason 'bullshit' also hides the point for everyone
 * (soft delete via dedup_removed_at: recoverable, and it still blocks importers from recreating it)
 *
 * body @param {'valid'|'invalid'} status
 * body @param {string} rating - valid only
 * body @param {string} reason - invalid only
 * body @param {boolean} danger
 */
location.post('/:id/visit', async (c) => {
  const user = c.get('user')
  const id = parseInt(utils.decrypt(c.req.param('id'), 'location'))
  const { status, rating, reason, danger } = await c.req.json()

  if (status !== 'valid' && status !== 'invalid') throw new HTTPException(400, { message: 'Invalid status' })
  const r = status === 'valid' && RATINGS.includes(rating) ? rating : null
  const why = status === 'invalid' ? (REASONS.includes(reason) ? reason : 'not_found') : null

  await locationService.hasAccess(id, user)
  const isAdmin = utils.isAdmin(user)
  // Admin : statut global (tout le monde le voit). Autres : statut personnel, vu par eux, leurs amis et les admins.
  if (isAdmin) await dao.location.setStatus(id, status, r, why, !!danger)
  else await dao.location.setPersonalStatus(id, user.id, status, r, why, !!danger)
  await dao.location.addVisit(id, user.id, status, r, why, !!danger)
  const raw = await dao.location.getRaw(id).catch(() => null)
  logActivity(c, user.id, 'location_status', { type: 'location', id, label: raw?.name }, { status, ...(r && { rating: r }), ...(why && { reason: why }), ...(danger && { danger: true }), ...(isAdmin && { global: true }) })

  // « Bullshit » d'un admin : point masqué pour tout le monde. D'un autre : simple Invalid personnel (masqué pour lui, ses amis, les admins)
  if (why === 'bullshit') {
    if (isAdmin) await dao.location.hide(id)
    return c.json({ removed: true })
  }

  const scope = await locationService.statusScope(user)
  const item = await dao.location.get(id, user.id, scope)
  return c.json(item ? locationService.formatLocation(item, scope) : {})
})

/**
 * POST /location
 * @description Add location
 *
 * route @param {string} id - Location encoded id
 */
location.delete('/:id', locationMiddleware, async (c) => {
  const id = c.get('id')
  const user = c.get('user')

  const loc = await dao.location.getRaw(id)

  await dao.location.delete(id)
  await utils.deleteImage(loc.image)
  await dao.favorite.removeLocationEverywhere(id)
  logActivity(c, user.id, 'location_delete', { type: 'location', id, label: loc.name }, loc.user_id !== user.id ? { ownerId: loc.user_id } : null)

  return c.json({})
})

/**
 * Notes privées sur un point (superusers → admins)
 * - un superuser écrit SA note et lit la sienne + celles de ses amis ; un admin lit toutes les notes et peut en supprimer
 * - les autres utilisateurs n'y ont pas accès
 */
const noteAccess = (user: any) => {
  if (!utils.isSuperUser(user)) throw new HTTPException(403, { message: 'Notes are for superusers' })
  return utils.isAdmin(user)
}
// notes visibles par un superuser : les siennes et celles de ses amis
const noteScope = async (user: any) => [user.id, ...(await dao.friend.getUserFriends(user.id))]
const formatNote = (n: any, user: any) => ({
  id: n.id,
  body: n.body,
  createdAt: n.createdAt,
  updatedAt: n.updatedAt,
  mine: n.userId === user.id,
  author: { id: utils.encrypt(n.userId.toString(), 'user'), username: n.username, image: n.image },
})

/**
 * GET /location/:id/notes
 * @returns {Note[]} toutes les notes (admin) ; la sienne et celles de ses amis (superuser)
 */
location.get('/:id/notes', async (c) => {
  const user = c.get('user')
  const isAdmin = noteAccess(user)
  const id = parseInt(utils.decrypt(c.req.param('id'), 'location'))
  const rows = await dao.note.getForLocation(id, isAdmin ? null : await noteScope(user))
  return c.json(rows.map((n: any) => formatNote(n, user)))
})

/**
 * PUT /location/:id/notes
 * @description Crée ou remplace sa note sur ce point (texte vide = supprime sa note)
 * body @param {string} body
 */
location.put('/:id/notes', async (c) => {
  const user = c.get('user')
  const isAdmin = noteAccess(user)
  const id = parseInt(utils.decrypt(c.req.param('id'), 'location'))
  const { body } = await c.req.json()
  const text = typeof body === 'string' ? body.trim().slice(0, 4000) : ''

  const loc = await dao.location.getRaw(id).catch(() => null)
  if (text) {
    await dao.note.upsert(id, user.id, text)
    logActivity(c, user.id, 'note_save', { type: 'location', id, label: loc?.name }, { excerpt: text.slice(0, 140) })
  } else {
    const own = (await dao.note.getForLocation(id, [user.id]))[0]
    if (own) {
      await dao.note.delete(own.id)
      logActivity(c, user.id, 'note_delete', { type: 'location', id, label: loc?.name })
    }
  }
  const rows = await dao.note.getForLocation(id, isAdmin ? null : await noteScope(user))
  return c.json(rows.map((n: any) => formatNote(n, user)))
})

/**
 * DELETE /location/:id/notes/:noteId
 * @description Supprime une note : la sienne, ou n'importe laquelle pour un admin
 */
location.delete('/:id/notes/:noteId{[0-9]+}', async (c) => {
  const user = c.get('user')
  const isAdmin = noteAccess(user)
  const noteId = parseInt(c.req.param('noteId'))
  const n = await dao.note.getById(noteId)
  if (!n) throw new HTTPException(404, { message: 'Note not found' })
  if (!isAdmin && n.userId !== user.id) throw new HTTPException(403, { message: 'Not your note' })
  await dao.note.delete(noteId)
  const loc = await dao.location.getRaw(n.locationId).catch(() => null)
  logActivity(c, user.id, 'note_delete', { type: 'location', id: n.locationId, label: loc?.name }, n.userId !== user.id ? { authorId: n.userId } : null)
  return c.json({})
})

export default location
