import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serveStatic } from 'hono/bun'
import { HTTPException } from 'hono/http-exception'
import { bodyLimit } from 'hono/body-limit'
import { secureHeaders } from 'hono/secure-headers'

import { start } from '@core/init'
import config from 'config'
import dao from 'dao'

import auth from 'controller/auth'
import location from 'controller/location'
import account from 'controller/account'
import favorite from 'controller/favorite'
import friend from 'controller/friend'
import user from 'controller/user'
import admin from 'controller/admin'
import exploration from 'controller/exploration'
import push from 'controller/push'
import clientError from 'controller/clientError'
import { startScheduler } from 'service/scheduler'
import { watchResponse } from 'service/security'
import { gzipJson } from 'service/gzip'

await start()

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

// En-têtes de sécurité (avant les images pour s'appliquer aussi à elles).
// CORP cross-origin : le front charge les images depuis l'origine de l'API ; HSTS laissé au proxy.
app.use(
  '*',
  secureHeaders({
    crossOriginResourcePolicy: 'cross-origin',
    crossOriginOpenerPolicy: false,
    strictTransportSecurity: false,
    referrerPolicy: 'strict-origin-when-cross-origin',
  }),
)
// Images : aucun script ni contenu actif même si le fichier n'est pas une vraie image
app.use('/img/*', async (c, next) => {
  await next()
  c.res.headers.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox")
})

const noImage = () => {
  throw new HTTPException(404, { message: 'no image found' })
}
app.use('/img/locations/*', serveStatic({ root: './', onNotFound: noImage }))
app.use('/img/users/*', serveStatic({ root: './', onNotFound: noImage }))

// CORS : origines du front (CORS_ORIGINS / FRONT_URL) ; hors production, aussi le front local et le réseau local
const toOrigin = (v: string) => {
  try {
    return new URL(v).origin
  } catch {
    return null
  }
}
const allowedOrigins = new Set(config.corsOrigins.map(toOrigin).filter(Boolean))
const devOrigin = /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/
app.use(
  '*',
  cors({
    origin: (origin) => (allowedOrigins.has(origin) || (!config.production && devOrigin.test(origin)) ? origin : null),
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposeHeaders: ['Content-Length'],
    maxAge: 600,
  }),
)

// Journal de sécurité : chaque réponse est examinée (refus, jetons faux, limites, rafales de requêtes)
app.use('*', async (c, next) => {
  await next()
  try {
    watchResponse(c)
  } catch (e) {
    console.error('[security]', e)
  }
})

// Spots de la carte, d'un trajet ou d'une liste : réponses de plusieurs Mo
app.use('/location/*', gzipJson)
app.use('/favorite/*', gzipJson)

// Taille des envois : 10 Mo (photo de spot ou de profil) ; 60 Mo pour les imports admin (KML/KMZ)
const tooLarge = () => {
  throw new HTTPException(413, { message: 'File too large' })
}
app.use('/admin/*', bodyLimit({ maxSize: 60 * 1024 * 1024, onError: tooLarge }))
app.use('*', async (c, next) => (c.req.path.startsWith('/admin/') ? next() : bodyLimit({ maxSize: 10 * 1024 * 1024, onError: tooLarge })(c, next)))

app.options('*', (c) => {
  return c.body(null, 204)
})

app.route('/auth', auth)
app.route('/location', location)
app.route('/account', account)
app.route('/favorite', favorite)
app.route('/friend', friend)
app.route('/users', user)
app.route('/admin', admin)
app.route('/exploration', exploration)
app.route('/push', push)
app.route('/client-error', clientError)

// Selenium laisse échapper une erreur quand Chromedriver s'arrête : sans ceci, toute l'API tombe avec lui
process.on('unhandledRejection', (e: any) => console.error('[unhandled]', e?.stack || e))

// Daily automatic runs at random times (Pinterest, importers, then dedup in the evening)
startScheduler()

export default {
  port: config.port,
  fetch: app.fetch,
}
