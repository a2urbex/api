import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serveStatic } from 'hono/bun'
import { HTTPException } from 'hono/http-exception'
import { bodyLimit } from 'hono/body-limit'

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
import { startScheduler } from 'service/scheduler'

await start()

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

const noImage = () => {
  throw new HTTPException(404, { message: 'no image found' })
}
app.use('/img/locations/*', serveStatic({ root: './', onNotFound: noImage }))
app.use('/img/users/*', serveStatic({ root: './', onNotFound: noImage }))

app.use(
  '*',
  cors({
    origin: '*',
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposeHeaders: ['Content-Length'],
    maxAge: 600,
    credentials: true,
  }),
)

// Taille des envois : 10 Mo (photo de spot ou de profil) ; 60 Mo pour les imports admin (KML/KMZ)
const tooLarge = () => {
  throw new HTTPException(413, { message: 'File too large' })
}
app.use('/admin/*', bodyLimit({ maxSize: 60 * 1024 * 1024, onError: tooLarge }))
app.use('*', async (c, next) => (c.req.path.startsWith('/admin/') ? next() : bodyLimit({ maxSize: 10 * 1024 * 1024, onError: tooLarge })(c, next)))

app.options('*', (c) => {
  return c.text('', 204)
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

// Daily automatic runs at random times (Pinterest, importers, then dedup in the evening)
startScheduler()

export default {
  port: config.port,
  fetch: app.fetch,
}
