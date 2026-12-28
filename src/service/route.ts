import { HTTPException } from 'hono/http-exception'

import config from 'config'
import { hit, refund } from 'service/rateLimit'

// Trajet en voiture entre deux points (OSRM, données OpenStreetMap).
// Le départ et l'arrivée ne sont jamais écrits dans les journaux, et OSRM ne sait pas qui cherche.

export type Point = [number, number] // [lat, lon]
export type Route = { points: Point[]; distance: number }

const MAX_STRAIGHT = 1_200_000
const MAX_ROUTE = 1_500_000
const MAX_SNAP = 20_000 // OSRM rattache un point en pleine mer à une route parfois à des milliers de km
const MAX_BYTES = 5 * 1024 * 1024
const MAX_POINTS = 50_000
const TIMEOUT = 20_000 // réseau lent ; l'app, elle, attend 30 s
const USER_AGENT = 'a2urbex/1.0 (https://a2urbex.com)'

const R = 6_371_000
const rad = (d: number) => (d * Math.PI) / 180
export const distance = (a: Point, b: Point) => {
  const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

const bad = (message: string) => new HTTPException(400, { message })
const refused = (message: string) => new HTTPException(422, { message })
const unavailable = () => new HTTPException(502, { message: 'Route search is unavailable. Try again in a moment.' })
const busy = (seconds: number) => {
  const message = 'Route search is busy. Try again in a moment.'
  return new HTTPException(503, { message, res: new Response(message, { status: 503, headers: { 'Retry-After': String(seconds) } }) })
}
const NO_ROUTE = 'No driving route between these places.'

// 3 décimales : environ 100 m, assez pour un trajet et moins précis que la position réelle
const parsePoint = (p: any, name: string): Point => {
  const { lat, lon } = p ?? {}
  if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
    throw bad(`Invalid ${name}`)
  return [Number(lat.toFixed(3)), Number(lon.toFixed(3))]
}

export const parseRouteInput = (body: any): { from: Point; to: Point; radius: number } => {
  const from = parsePoint(body?.from, 'start')
  const to = parsePoint(body?.to, 'destination')
  const km = body?.radiusKm
  if (typeof km !== 'number' || !Number.isInteger(km) || km < 1 || km > 50) throw bad('Invalid distance')
  if (from[0] === to[0] && from[1] === to[1]) throw bad('Start and destination are the same.')
  if (distance(from, to) > MAX_STRAIGHT) throw refused('This route is too long. The limit is 1,500 km.')
  return { from, to, radius: km * 1000 }
}

/** Adresse OSRM de la configuration : https obligatoire, http seulement en local. null = recherche désactivée */
export const parseOsrmUrl = (value: string): string | null => {
  try {
    const url = new URL(value)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null
    if (url.username || url.password || url.search || url.hash) return null
    return url.origin + url.pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

const base = parseOsrmUrl(config.osrmUrl)
if (!base) console.error('[route] invalid OSRM_URL: route search is disabled')

const readLimited = async (res: Response) => {
  if (!res.body) throw new Error('empty')
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body as any) {
    size += chunk.byteLength
    if (size > MAX_BYTES) throw new Error('too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Vérifie la réponse d'OSRM avant d'en utiliser quoi que ce soit */
export const parseOsrm = (data: any): Route => {
  if (data?.code === 'NoRoute' || data?.code === 'NoSegment') throw refused(NO_ROUTE)
  const route = data?.routes?.[0]
  const coords = route?.geometry?.coordinates
  if (data?.code !== 'Ok' || !Number.isFinite(route?.distance) || !Array.isArray(coords) || coords.length < 2 || coords.length > MAX_POINTS) throw unavailable()
  if (data.waypoints?.some((w: any) => Number(w?.distance) > MAX_SNAP)) throw refused(NO_ROUTE)
  if (route.distance > MAX_ROUTE) throw refused('This route is too long. The limit is 1,500 km.')

  const points: Point[] = coords.map((p: any) => [p?.[1], p?.[0]])
  for (let i = 0; i < points.length; i++) {
    const [lat, lon] = points[i]
    if (typeof lat !== 'number' || typeof lon !== 'number' || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) throw unavailable()
    if (i && Math.abs(lon - points[i - 1][1]) > 180) throw refused(NO_ROUTE)
  }
  return { points, distance: route.distance }
}

// Serveur public d'OSRM : une requête à la fois, une par seconde, et 8 par minute pour toute l'app
let queue: Promise<unknown> = Promise.resolve()
let waiting = 0
let lastCall = 0
let calls: number[] = []

const fetchRoute = async (from: Point, to: Point): Promise<Route> => {
  const wait = lastCall + 1000 - Date.now()
  if (wait > 0) await Bun.sleep(wait)
  lastCall = Date.now()

  const at = (p: Point) => `${p[1].toFixed(3)},${p[0].toFixed(3)}`
  let data: any
  try {
    const res = await fetch(`${base}/route/v1/driving/${at(from)};${at(to)}?overview=full&geometries=geojson`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT),
    })
    // 400 : OSRM y répond aussi « pas de route », avec un code dans le corps
    if (!res.ok && res.status !== 400) throw new Error(`HTTP ${res.status}`)
    data = await readLimited(res)
  } catch (e: any) {
    // le message d'erreur peut contenir l'adresse appelée, donc les positions : seul le type est noté
    console.error('[route] OSRM call failed:', e?.name || 'Error')
    throw unavailable()
  }
  return parseOsrm(data)
}

const TTL = 10 * 60_000
const MAX_CACHE = 200
const cache = new Map<string, { at: number; route: Route }>()

/** Trajet d'un compte, gardé 10 min après sa dernière lecture : changer le rayon ou un filtre ne rappelle pas OSRM */
export const getRoute = async (userId: number, from: Point, to: Point): Promise<Route> => {
  if (!base) throw unavailable()
  const now = Date.now()
  for (const [k, v] of cache) if (now - v.at > TTL) cache.delete(k)

  const key = `${userId}|${from}|${to}`
  const kept = cache.get(key)
  if (kept) {
    kept.at = now // trajet encore à l'écran : ses filtres doivent marcher même si OSRM est en panne
    return kept.route
  }

  hit(`route:10m:${userId}`, 10, 10 * 60_000)
  try {
    hit(`route:1h:${userId}`, 30, 3600_000)
  } catch (e) {
    refund(`route:10m:${userId}`)
    throw e
  }
  calls = calls.filter((t) => now - t < 60_000)
  if (calls.length >= 8 || waiting >= 3) {
    refund(`route:10m:${userId}`)
    refund(`route:1h:${userId}`)
    throw busy(calls.length >= 8 ? Math.ceil((60_000 - (now - calls[0])) / 1000) : 5)
  }
  calls.push(now)

  waiting++
  const job = queue.then(() => fetchRoute(from, to))
  queue = job.catch(() => {})
  try {
    const route = await job
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!)
    cache.set(key, { at: Date.now(), route })
    return route
  } catch (e: any) {
    // panne d'OSRM : l'essai ne compte pas pour le compte (la limite de toute l'app, elle, reste)
    if (e?.status === 502) {
      refund(`route:10m:${userId}`)
      refund(`route:1h:${userId}`)
    }
    throw e
  } finally {
    waiting--
  }
}

// --- Géométrie ---

// Projection locale en mètres : exacte à mieux que 1 % aux distances cherchées (50 km au plus)
const toSegment = (p: Point, a: Point, b: Point): { d: number; t: number } => {
  const kx = rad(1) * R * Math.cos(rad(p[0]))
  const ky = rad(1) * R
  const ax = (a[1] - p[1]) * kx, ay = (a[0] - p[0]) * ky
  const dx = (b[1] - a[1]) * kx, dy = (b[0] - a[0]) * ky
  const l2 = dx * dx + dy * dy
  const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0
  return { d: Math.hypot(ax + t * dx, ay + t * dy), t }
}

// Par blocs : sur un tracé en zigzag, Douglas-Peucker coûte le carré du nombre de points et bloquerait l'API
const BLOCK = 128
/** Douglas-Peucker sans récursion (les longs trajets ont des dizaines de milliers de points) */
export const simplify = (pts: Point[], tolerance: number): Point[] => {
  const keep = new Uint8Array(pts.length)
  keep[0] = keep[pts.length - 1] = 1
  const stack: [number, number][] = []
  for (let i = 0; i < pts.length - 1; i += BLOCK) {
    keep[i] = 1
    stack.push([i, Math.min(i + BLOCK, pts.length - 1)])
  }
  while (stack.length) {
    const [i, j] = stack.pop()!
    let far = 0, at = -1
    for (let k = i + 1; k < j; k++) {
      const { d } = toSegment(pts[k], pts[i], pts[j])
      if (d > far) [far, at] = [d, k]
    }
    if (far > tolerance) {
      keep[at] = 1
      stack.push([i, at], [at, j])
    }
  }
  return pts.filter((_, i) => keep[i])
}

/** Tracé pour l'écran : 5 000 points au plus */
export const displayLine = (pts: Point[]): Point[] => {
  let out = simplify(pts, 10)
  for (let tol = 20; out.length > 5000; tol *= 2) out = simplify(out, tol)
  return out
}

export type Section = { points: Point[]; starts: number[]; bbox: [number, number, number, number] }

/** Découpe le trajet en 40 sections au plus, chacune avec son cadre élargi du rayon (présélection en SQL) */
export const sections = (pts: Point[], radius: number): Section[] => {
  const total = pts.reduce((n, p, i) => (i ? n + distance(pts[i - 1], p) : 0), 0)
  const size = Math.max(20_000, total / 40)
  const out: Section[] = []
  let cur: Point[] = [pts[0]], starts: number[] = [], run = 0, from = 0
  const close = () => {
    const lats = cur.map((p) => p[0]), lons = cur.map((p) => p[1])
    const dLat = (radius * 1.01) / (rad(1) * R)
    const lat = Math.min(89, Math.max(...lats.map(Math.abs)) + dLat)
    const dLon = dLat / Math.cos(rad(lat))
    out.push({ points: cur, starts, bbox: [Math.min(...lats) - dLat, Math.min(...lons) - dLon, Math.max(...lats) + dLat, Math.max(...lons) + dLon] })
  }
  for (let i = 1; i < pts.length; i++) {
    starts.push(run)
    run += distance(pts[i - 1], pts[i])
    cur.push(pts[i])
    if (run - from >= size && i < pts.length - 1) {
      close()
      cur = [pts[i]]
      starts = []
      from = run
    }
  }
  close()
  return out
}

/** Écart à la route et position sur le trajet, en mètres ; null si le point est trop loin */
export const locate = (p: Point, parts: Section[], radius: number): { off: number; at: number } | null => {
  let off = Infinity, at = 0
  for (const { points, starts, bbox } of parts) {
    if (p[0] < bbox[0] || p[0] > bbox[2] || p[1] < bbox[1] || p[1] > bbox[3]) continue
    for (let i = 1; i < points.length; i++) {
      const { d, t } = toSegment(p, points[i - 1], points[i])
      if (d < off) {
        off = d
        at = starts[i - 1] + t * distance(points[i - 1], points[i])
      }
    }
  }
  return off <= radius ? { off, at } : null
}
