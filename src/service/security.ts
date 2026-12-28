import { Context } from 'hono'
import jwt from 'jsonwebtoken'

import config from 'config'
import { logActivity } from 'service/activity'
import { clientIp } from 'service/rateLimit'
import { notify } from 'service/notify'

// Journal de sécurité (Admin › Activity › Security) : accès refusés, appels sans session ou avec un jeton
// trafiqué, blocages par limite, rafales de requêtes et exploration d'identifiants (scraping).
// Écrit dans activity_log avec des actions « security_* », jamais affichées dans le fil principal.
export const SECURITY_ACTIONS = [
  'security_forbidden',
  'security_unauthenticated',
  'security_bad_token',
  'security_rate_limited',
  'security_scrape',
  'security_probe',
  'security_bruteforce',
  'login_failed',
  'password_change_failed',
  'backup_password_failed',
]

const REPEAT_WINDOW = 10 * 60_000 // même IP + même événement + même URL : une ligne par 10 min, avec le nombre de répétitions
const RATE_WINDOW = 5 * 60_000
const RATE_LIMIT = Number(process.env.SCRAPE_LIMIT) || 600 // requêtes / 5 min / IP (≈ 2 par seconde sans arrêt)
const PROBE_LIMIT = 25 // refus ou introuvables sur des identifiants / 10 min / IP
const PROBE_WINDOW = 10 * 60_000
const ALERT_COOLDOWN = 30 * 60_000

// --- Alertes aux admins (notification push, canal admin_security) ---
// une alerte par IP et par type toutes les 30 min, et 10 au plus par heure en tout (une attaque massive ne doit pas
// saturer les téléphones des admins : le détail reste dans Admin › Activity › Security)
const ALERTS_PER_HOUR = 10
const sentAlerts: number[] = []
const alertAdmins = (kind: string, ip: string, title: string, body: string, byIp = true) => {
  const key = `alert:${kind}:${ip}`
  const now = Date.now()
  if (alerted.has(key)) return
  alerted.set(key, now)
  while (sentAlerts.length && now - sentAlerts[0] > 3600_000) sentAlerts.shift()
  if (sentAlerts.length >= ALERTS_PER_HOUR) return
  sentAlerts.push(now)
  notify('admin_security', { title, body: `${body} · ${ip}`, url: byIp ? `/admin/activity?tab=security&ip=${encodeURIComponent(ip)}` : '/admin/activity?tab=security' }).catch(() => {})
}

// Brute force : échecs de connexion par IP, et par compte visé (depuis plusieurs adresses)
const LOGIN_WINDOW = 15 * 60_000
const LOGIN_IP_LIMIT = 6
const LOGIN_ACCOUNT_LIMIT = 8
const loginFails = new Map<string, number[]>()
const accountFails = new Map<string, number[]>()
const forged = new Map<string, number[]>()

export const noteLoginFailure = (c: Context, email: string) => {
  let ip = 'unknown'
  try {
    ip = clientIp(c)
  } catch {
    /* IP introuvable */
  }
  const byIp = push(loginFails, ip, LOGIN_WINDOW)
  if (byIp >= LOGIN_IP_LIMIT && !alerted.has(`bf:${ip}`)) {
    alerted.set(`bf:${ip}`, Date.now())
    record(c, 'security_bruteforce', `bf:${ip}`, { failures: byIp, minutes: LOGIN_WINDOW / 60_000, kind: 'ip' })
    alertAdmins('bruteforce', ip, 'Possible brute force on login', `${byIp} failed logins in ${LOGIN_WINDOW / 60_000} min`)
  }
  const account = email.trim().toLowerCase().slice(0, 180)
  const byAccount = push(accountFails, account, LOGIN_WINDOW)
  if (byAccount >= LOGIN_ACCOUNT_LIMIT && !alerted.has(`bfa:${account}`)) {
    alerted.set(`bfa:${account}`, Date.now())
    record(c, 'security_bruteforce', `bfa:${account}`, { failures: byAccount, minutes: LOGIN_WINDOW / 60_000, kind: 'account', email: account })
    alertAdmins('bruteforce-account', account, 'Account under attack', `${byAccount} failed logins in ${LOGIN_WINDOW / 60_000} min`, false)
  }
}

const lastLogged = new Map<string, { at: number; skipped: number }>()
const requests = new Map<string, number[]>()
const misses = new Map<string, number[]>()
const alerted = new Map<string, number>()

setInterval(() => {
  const now = Date.now()
  for (const [k, v] of lastLogged) if (now - v.at > REPEAT_WINDOW) lastLogged.delete(k)
  for (const [k, v] of requests) if (!v.length || now - v[v.length - 1] > RATE_WINDOW) requests.delete(k)
  for (const [k, v] of misses) if (!v.length || now - v[v.length - 1] > PROBE_WINDOW) misses.delete(k)
  for (const [k, t] of alerted) if (now - t > ALERT_COOLDOWN) alerted.delete(k)
  for (const m of [loginFails, accountFails, forged]) for (const [k, v] of m) if (!v.length || now - v[v.length - 1] > LOGIN_WINDOW) m.delete(k)
}, 5 * 60_000).unref?.()

const push = (map: Map<string, number[]>, key: string, windowMs: number) => {
  const now = Date.now()
  const list = (map.get(key) || []).filter((t) => now - t < windowMs)
  list.push(now)
  map.set(key, list)
  return list.length
}

// identifiants chiffrés (24+ caractères) remplacés par « :id » pour regrouper les répétitions
const shape = (path: string) => path.replace(/\/[0-9a-z]{24,}/g, '/:id').slice(0, 200)

// L'utilisateur, s'il y en a un : celui posé par le middleware, sinon le jeton s'il est valide (sans lever d'erreur)
const whoIs = (c: Context): number | null => {
  const u = c.get('user') as any
  if (u?.id) return u.id
  const token = c.req.header('authorization')?.split(' ')[1]
  if (!token) return null
  try {
    return (jwt.verify(token, config.jwtSecret) as any)?.id ?? null
  } catch {
    return null
  }
}

// jeton refusé : simplement expiré (normal) ou faux (signature, format) ?
const tokenState = (token: string): 'ok' | 'expired' | 'forged' => {
  try {
    jwt.verify(token, config.jwtSecret)
    return 'ok'
  } catch (e: any) {
    return e?.name === 'TokenExpiredError' ? 'expired' : 'forged'
  }
}

const record = (c: Context, action: string, key: string, meta: Record<string, unknown>) => {
  const now = Date.now()
  const prev = lastLogged.get(key)
  if (prev && now - prev.at < REPEAT_WINDOW) {
    prev.skipped++
    return
  }
  const repeated = prev?.skipped || 0
  lastLogged.set(key, { at: now, skipped: 0 })
  const ua = c.req.header('user-agent')?.slice(0, 200) || null
  logActivity(c, whoIs(c), action, { type: 'request', label: `${c.req.method} ${c.req.path}`.slice(0, 255) }, { ...meta, ua, ...(repeated && { repeatedBefore: repeated }) })
}

/** Appelé après chaque réponse (middleware global). */
export const watchResponse = (c: Context) => {
  if (c.req.method === 'OPTIONS' || c.req.path.startsWith('/img/')) return
  let ip = 'unknown'
  try {
    ip = clientIp(c)
  } catch {
    /* IP introuvable */
  }
  const status = c.res.status
  const path = c.req.path
  const pathShape = shape(path)
  const reason = (c.error as any)?.message || null

  // Rafale : beaucoup de requêtes depuis la même IP (scraping de la carte, des fiches…)
  const count = push(requests, ip, RATE_WINDOW)
  if (count > RATE_LIMIT && !alerted.has(`scrape:${ip}`)) {
    alerted.set(`scrape:${ip}`, Date.now())
    record(c, 'security_scrape', `scrape:${ip}`, { status, requests: count, minutes: RATE_WINDOW / 60_000, lastPath: pathShape })
    alertAdmins('scrape', ip, 'Possible scraping', `${count} requests in ${RATE_WINDOW / 60_000} min, last ${pathShape}`)
  }

  if (status < 400) return
  // connexion, mot de passe oublié… : déjà journalisés (login_failed), et les limites y sont normales
  const isAuth = path.startsWith('/auth/')

  // Exploration d'identifiants : refus / introuvables à la chaîne sur des URL à identifiant
  if ((status === 403 || status === 404) && /\/[0-9a-z]{24,}/.test(path)) {
    const n = push(misses, ip, PROBE_WINDOW)
    if (n >= PROBE_LIMIT && !alerted.has(`probe:${ip}`)) {
      alerted.set(`probe:${ip}`, Date.now())
      record(c, 'security_probe', `probe:${ip}`, { status, misses: n, minutes: PROBE_WINDOW / 60_000, lastPath: pathShape })
      alertAdmins('probe', ip, 'Someone is probing IDs', `${n} refused or missing IDs in ${PROBE_WINDOW / 60_000} min on ${pathShape}`)
    }
  }

  if (status === 403 && !isAuth && !path.startsWith('/admin/backups')) {
    record(c, 'security_forbidden', `403:${ip}:${pathShape}`, { status, reason })
  } else if (status === 401) {
    const token = c.req.header('authorization')?.split(' ')[1]
    // jeton expiré ou session révoquée : normal (fin de session), pas un incident
    if (reason === 'Session expired') return
    if (!token) record(c, 'security_unauthenticated', `401:${ip}:${pathShape}`, { status, reason })
    else if (tokenState(token) === 'forged') {
      record(c, 'security_bad_token', `401t:${ip}`, { status, reason: 'Token signature or format is invalid' })
      const n = push(forged, ip, LOGIN_WINDOW)
      if (n >= 5) alertAdmins('token', ip, 'Forged session tokens', `${n} forged tokens in ${LOGIN_WINDOW / 60_000} min`)
    }
  } else if (status === 429) {
    record(c, 'security_rate_limited', `429:${ip}:${pathShape}`, { status, reason })
    if (path === '/auth/login' || path.startsWith('/auth/password')) alertAdmins('ratelimit', ip, 'Login attempts blocked', `Rate limit reached on ${path}`)
  }
}
