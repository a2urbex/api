import { HTTPException } from 'hono/http-exception'

import utils from '@core/utils'
import dao from 'dao'
import { displayLine, locate, sections, simplify, type Route } from 'service/route'

const EARTH_R = 6371000
const MAX_ALONG = 5000 // même limite que l'ajout à une liste
const MAX_WORLD = 3000 // au-delà, la carte du monde reçoit des groupes et non des points
const CELL_PX = 32
const toRad = (d: number) => (d * Math.PI) / 180

const zoneBbox = (zone: Zone): [number, number, number, number] => {
  if (zone.type === 'circle') {
    const dLat = (zone.radius / EARTH_R) * (180 / Math.PI)
    const dLon = dLat / Math.max(Math.cos(toRad(zone.lat)), 0.01)
    return [zone.lat - dLat, zone.lon - dLon, zone.lat + dLat, zone.lon + dLon]
  }
  const lats = zone.points.map((p) => p[0])
  const lons = zone.points.map((p) => p[1])
  return [Math.min(...lats), Math.min(...lons), Math.max(...lats), Math.max(...lons)]
}

// Groupe posé près du centre de sa case : deux voisins ne se recouvrent pas
const cellPoint = (c: { x: number; y: number; lat: number; lon: number }, zoom: number) => {
  const k = (256 * 2 ** zoom) / CELL_PX
  const near = (v: number, cell: number) => Math.min(cell + 0.6, Math.max(cell + 0.4, v))
  const x = near(((Number(c.lon) + 180) / 360) * k, Number(c.x))
  const y = near((0.5 - Math.log(Math.tan(Math.PI / 4 + toRad(Number(c.lat)) / 2)) / (2 * Math.PI)) * k, Number(c.y))
  return { lat: (2 * Math.atan(Math.exp((0.5 - y / k) * 2 * Math.PI)) - Math.PI / 2) * (180 / Math.PI), lon: (x / k) * 360 - 180 }
}

const inZone = (zone: Zone, lat: number, lon: number) => {
  if (zone.type === 'circle') {
    const dLat = toRad(lat - zone.lat)
    const dLon = toRad(lon - zone.lon)
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(zone.lat)) * Math.cos(toRad(lat)) * Math.sin(dLon / 2) ** 2
    return 2 * EARTH_R * Math.asin(Math.sqrt(h)) <= zone.radius
  }
  // ray casting
  let inside = false
  const pts = zone.points
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [yi, xi] = pts[i]
    const [yj, xj] = pts[j]
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

const locationService = {
  /**
   * Qui voit les statuts / notes personnels de qui : un admin voit tout ;
   * un autre voit les siens et ceux de ses amis ; un visiteur, le statut global seulement.
   */
  statusScope: async (user: User | any): Promise<number[] | 'all'> => {
    if (!user) return []
    if (utils.isAdmin(user)) return 'all'
    return [user.id, ...(await dao.friend.getUserFriends(user.id))]
  },

  /** Hors superuser : seulement ses points et ceux de ses amis, sans filtre par source */
  restrictOwners: async (user: User, filters: SearchFilters) => {
    if (utils.isSuperUser(user)) return
    filters.users = [user.id, ...(await dao.friend.getUserFriends(user.id))]
    delete filters.sources
    delete filters.excludedSources
  },

  getLocations: async (user: User | any, filters: SearchFilters = {}, self: boolean = false, zone: Zone | null = null) => {
    const viewer = await locationService.statusScope(user)
    // Liste partagée : tous ses membres voient les mêmes points et les mêmes statuts, amis entre eux ou non, admin ou non
    const members: number[] | null = filters.favoriteId ? await dao.favorite.getUsers(filters.favoriteId) : null
    filters.statusScope = members ? (members.includes(user?.id) ? members : []) : viewer
    if (user && !members) {
      if (self) {
        filters.users = [user.id]
      } else {
        await locationService.restrictOwners(user, filters)
      }
    }

    if (zone) {
      filters.bbox = zoneBbox(zone)
      delete filters.page
      const rows = (await dao.location.getList(filters, user?.id)).filter((l: any) => inZone(zone, l.lat, l.lon))
      return { count: rows.length, list: rows.map((item: any) => locationService.formatLocation(item, viewer)) }
    }

    const count = await dao.location.getCount(filters)
    const list = await dao.location.getList(filters, user?.id)

    return { count: count.total, list: list.map((item: any) => locationService.formatLocation(item, viewer)) }
  },

  /**
   * Points à moins de `radius` mètres d'un trajet, dans l'ordre du trajet.
   * Au-delà de MAX_ALONG, on garde les plus proches de la route.
   */
  getAlongRoute: async (user: User, filters: SearchFilters, route: Route, radius: number) => {
    filters.statusScope = await locationService.statusScope(user)
    await locationService.restrictOwners(user, filters)

    const parts = sections(simplify(route.points, Math.min(100, radius * 0.01)), radius)
    const rows = await dao.location.getPositions({ ...filters, boxes: parts.map((p) => p.bbox) })
    const near: { id: number; off: number; at: number }[] = []
    for (const r of rows) {
      const pos = locate([Number(r.lat), Number(r.lon)], parts, radius)
      if (pos) near.push({ id: r.id, ...pos })
    }
    const kept = near.sort((a, b) => a.off - b.off).slice(0, MAX_ALONG).sort((a, b) => a.at - b.at)

    // mêmes filtres et mêmes droits à la seconde lecture : l'identifiant seul ne donne accès à rien
    const items: any[] = kept.length ? await dao.location.getList({ ...filters, ids: kept.map((k) => k.id) }, user.id) : []
    const byId = new Map(items.map((i) => [i.id, i]))
    const list = kept.flatMap((k) => {
      const item = byId.get(k.id)
      return item ? [{ ...locationService.formatLocation(item, filters.statusScope), offRouteM: Math.round(k.off), routeM: Math.round(k.at) }] : []
    })
    return { count: near.length, truncated: near.length > MAX_ALONG, route: { points: displayLine(route.points), distanceM: Math.round(route.distance) }, list }
  },

  /** Carte sans pays choisi : groupes comptés par la base, ou vrais points si le cadre en contient peu */
  getWorld: async (user: User, filters: SearchFilters, bbox: [number, number, number, number], zoom: number) => {
    filters.statusScope = await locationService.statusScope(user)
    await locationService.restrictOwners(user, filters)
    filters.bbox = bbox

    const cells = (await dao.location.getCells(filters, zoom, CELL_PX)).map((c) => ({ n: Number(c.n), ...cellPoint(c, zoom) }))
    const count = cells.reduce((sum, c) => sum + c.n, 0)
    if (count > MAX_WORLD) return { count, cells }

    const list = count ? await dao.location.getList(filters, user.id) : []
    return { count, list: list.map((item: any) => locationService.formatLocation(item, filters.statusScope)) }
  },

  /** [sud, ouest, nord, est] ramené au monde affichable (Mercator s'arrête à 85°) */
  parseBbox: (bbox: any): [number, number, number, number] | null => {
    if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) return null
    const clamp = (v: number, max: number) => Math.min(max, Math.max(-max, v))
    const out: [number, number, number, number] = [clamp(bbox[0], 85), clamp(bbox[1], 180), clamp(bbox[2], 85), clamp(bbox[3], 180)]
    return out[0] < out[2] && out[1] < out[3] ? out : null
  },

  parseZone: (zone: any): Zone | null => {
    if (zone?.type === 'circle') {
      const lat = Number(zone.lat), lon = Number(zone.lon), radius = Number(zone.radius)
      if ([lat, lon, radius].every(Number.isFinite) && radius > 0 && radius <= 2000000) return { type: 'circle', lat, lon, radius }
    }
    if (zone?.type === 'polygon' && Array.isArray(zone.points) && zone.points.length >= 3 && zone.points.length <= 500) {
      const points = zone.points.map((p: any) => [Number(p[0]), Number(p[1])] as [number, number])
      if (points.every((p: number[]) => p.every(Number.isFinite))) return { type: 'polygon', points }
    }
    return null
  },

  /** scope (statusScope) : qui la personne a le droit de suivre ; sert à masquer l'auteur d'un spot au profil privé */
  formatLocation: (item: any, scope: number[] | 'all' = []) => {
    // Profil privé : l'auteur n'est montré qu'à lui-même, à ses amis et aux admins (l'id seul suffirait à recouper ses spots)
    if (Number(item.ownerPrivate) && scope !== 'all' && !scope.includes(item.userId)) {
      item.userId = item.userUsername = item.userImage = null
      item.contributorHidden = true
    }
    delete item.ownerPrivate

    item.id = utils.encrypt(item.id.toString(), 'location')
    item.fids = item.fids?.split(',').map((fid: number) => utils.encrypt(fid.toString(), 'favorite'))
    item.image = utils.getImageUrl(item.image)
    item.image_maps = utils.getImageUrl(item.image_maps)
    item.userImage = utils.getImageUrl(item.userImage)

    if (!item.fids) item.fids = []
    if (item.userId) item.userId = utils.encrypt(item.userId.toString(), 'user')

    return item
  },

  hasAccess: async (locationId: number, user: User) => {
    if (utils.isSuperUser(user)) return

    const friends = await dao.friend.getUserFriends(user.id)
    const location = await dao.location.getUser(locationId)

    const list = [...friends, user.id]
    if (!list.includes(location?.user_id)) throw new HTTPException(403, { message: 'Location is private' })
  },

  /**
   * Garde les ids de points existants et visibles par l'utilisateur (soi + amis, tout pour un superuser)
   */
  filterAccessible: async (locationIds: number[], user: User): Promise<number[]> => {
    if (!locationIds.length) return []
    const owners = utils.isSuperUser(user) ? null : [user.id, ...(await dao.friend.getUserFriends(user.id))]
    return dao.location.filterIds([...new Set(locationIds)], owners)
  },
}

export default locationService
