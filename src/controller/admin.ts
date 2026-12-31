import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'crypto'
import { Readable } from 'stream'
import fs from 'fs'
import bcrypt from 'bcrypt'

import dao from 'dao'
import utils from '@core/utils'
import config from 'config'
import { authMiddleware, ticketMiddleware, adminMiddleware } from 'service/middleware'
import { DedupJob, registry, startDedup } from 'service/dedup'
import importService from 'service/import'
import geocoderService from 'service/geocoder'
import pinterestService, { PinterestJob, registry as pinterestRegistry } from 'service/pinterest'
import { notify, reportImport, CHANNELS, Channel } from 'service/notify'
import { listImporters, startImport, getJob as getImportJob } from 'service/importers'
import { getSchedule } from 'service/scheduler'
import { issueTicket } from 'service/streamTicket'
import { hit, refund } from 'service/rateLimit'
import { startDump, startImages, listBackups, backupPath, dumpName, imagesName } from 'service/backup'
import { logActivity } from 'service/activity'
import { SECURITY_ACTIONS } from 'service/security'
import { searchSpots, readIds } from 'service/wordRemover'
import { getStats as getImageStats, startOptimize, getJob as getImageJob, deleteOrphans } from 'service/images'

const admin = new Hono<{ Bindings: Bindings; Variables: Variables }>()

// Journal : toute action d'admin qui modifie quelque chose (les sauvegardes sont journalisées à part, avec la cible)
const ADMIN_ACTIONS: [RegExp, string][] = [
  [/^\/admin\/dedup\/start$/, 'Started a dedup'],
  [/^\/admin\/dedup\/[^/]+\/stop$/, 'Stopped a dedup'],
  [/^\/admin\/pinterest\/run$/, 'Ran a Pinterest import'],
  [/^\/admin\/pinterest\/settings$/, 'Changed Pinterest settings'],
  [/^\/admin\/pinterest\/[^/]+\/stop$/, 'Stopped a Pinterest import'],
  [/^\/admin\/pinterest\/[^/]+$/, 'Deleted a Pinterest run'],
  [/^\/admin\/importers\/([^/]+)\/run$/, 'Ran the $1 importer'],
  [/^\/admin\/importers\/jobs\/[^/]+\/stop$/, 'Stopped an importer'],
  [/^\/admin\/imports$/, 'Imported a KML file'],
  [/^\/admin\/imports\/[^/]+$/, 'Deleted an import'],
  [/^\/admin\/sources\/merge$/, 'Merged sources'],
  [/^\/admin\/sources(\/[^/]+)?$/, 'Edited sources'],
  [/^\/admin\/notify$/, 'Sent a notification'],
  [/^\/admin\/images\/optimize$/, 'Started an image optimization'],
  [/^\/admin\/images\/jobs\/[^/]+\/stop$/, 'Stopped an image optimization'],
  [/^\/admin\/images\/orphans\/delete$/, 'Deleted orphan images'],
]
admin.use('*', async (c, next) => {
  await next()
  if (c.req.method === 'GET' || c.res.status >= 400) return
  const path = c.req.path
  if (path.startsWith('/admin/backups') || path.startsWith('/admin/client-errors') || path.startsWith('/admin/spots') || path === '/admin/stream-ticket') return
  const user = c.get('user') as any
  if (!user) return
  const hit = ADMIN_ACTIONS.find(([re]) => re.test(path))
  const label = hit ? path.replace(hit[0], hit[1]) : `${c.req.method} ${path}`
  logActivity(c, user.id, 'admin_action', { type: 'job', label })
})

/**
 * GET /admin/sources
 * List of sources with their active location counts. Used by the import and
 * Pinterest admin screens to populate the source selector.
 */
admin.get('/sources', authMiddleware, adminMiddleware, async (c) => {
  const list = await dao.source.getListWithCounts()
  return c.json({ list })
})

/**
 * POST /admin/sources
 * Create a new source.
 * body @param {string} name
 */
admin.post('/sources', authMiddleware, adminMiddleware, async (c) => {
  let body: any = {}
  try {
    body = await c.req.json()
  } catch (_) {
    /* empty body */
  }
  const name = (body.name ?? '').toString().trim()
  if (!name) throw new HTTPException(400, { message: 'Name is required' })

  const existing = await dao.source.getByName(name)
  if (existing) throw new HTTPException(409, { message: `Source "${name}" already exists` })

  const res: any = await dao.source.create(name)
  return c.json({ id: res.insertId, name })
})

/**
 * PATCH /admin/sources/:id
 * Rename a source and reassign its locations to the new name.
 * body @param {string} name
 */
admin.patch('/sources/:id', authMiddleware, adminMiddleware, async (c) => {
  const id = parseInt(c.req.param('id'))
  if (!id) throw new HTTPException(400, { message: 'Invalid id' })

  let body: any = {}
  try {
    body = await c.req.json()
  } catch (_) {
    /* empty body */
  }
  const name = (body.name ?? '').toString().trim()
  if (!name) throw new HTTPException(400, { message: 'Name is required' })

  const source = await dao.source.getById(id)
  if (!source) throw new HTTPException(404, { message: 'Source not found' })

  const clash = await dao.source.getByName(name)
  if (clash && clash.id !== id) throw new HTTPException(409, { message: `Source "${name}" already exists` })

  // Keep location.source (string) in sync with the renamed source.
  if (source.name !== name) await dao.source.renameLocations(source.name, name)
  await dao.source.rename(id, name)
  return c.json({ id, name })
})

/**
 * DELETE /admin/sources/:id
 * Delete a source. Refused if locations still reference it (merge first).
 */
admin.delete('/sources/:id', authMiddleware, adminMiddleware, async (c) => {
  const id = parseInt(c.req.param('id'))
  if (!id) throw new HTTPException(400, { message: 'Invalid id' })

  const source = await dao.source.getById(id)
  if (!source) throw new HTTPException(404, { message: 'Source not found' })

  const count: any = await dao.source.countLocations(source.name)
  if (Number(count?.c ?? 0) > 0) {
    throw new HTTPException(409, {
      message: `Cannot delete: ${count.c} location(s) still use this source. Merge first.`,
    })
  }

  await dao.source.delete(id)
  return c.json({ ok: true })
})

/**
 * POST /admin/sources/merge
 * Reassign all locations of the given sources to the target, then delete them.
 * body @param {number} targetId
 * body @param {number[]} sourceIds - sources to merge into the target (target id is ignored if present)
 */
admin.post('/sources/merge', authMiddleware, adminMiddleware, async (c) => {
  let body: any = {}
  try {
    body = await c.req.json()
  } catch (_) {
    /* empty body */
  }

  const targetId = parseInt(body.targetId)
  const sourceIds: number[] = Array.isArray(body.sourceIds)
    ? body.sourceIds.map((x: any) => parseInt(x)).filter((x: number) => x && x !== targetId)
    : []

  if (!targetId) throw new HTTPException(400, { message: 'targetId is required' })
  if (!sourceIds.length) throw new HTTPException(400, { message: 'No sources to merge' })

  const target = await dao.source.getById(targetId)
  if (!target) throw new HTTPException(404, { message: 'Target source not found' })

  let merged = 0
  for (const sid of sourceIds) {
    const src = await dao.source.getById(sid)
    if (!src) continue
    await dao.source.renameLocations(src.name, target.name)
    await dao.source.delete(sid)
    merged++
  }

  return c.json({ ok: true, merged, target: target.name })
})

/**
 * POST /admin/dedup/start
 * Starts a deduplication job. Returns the job id immediately; progress is
 * streamed over /admin/dedup/:id/stream.
 *
 * body @param {number} radius - Optional - radius in meters (default 25)
 */
admin.post('/dedup/start', authMiddleware, adminMiddleware, async (c) => {
  const user = c.get('user')
  let body: any = {}
  try {
    body = await c.req.json()
  } catch (_) {
    /* empty body allowed */
  }
  const radiusM = Math.max(1, Math.min(1000, parseInt(body.radius) || 25))
  const { id, total } = await startDedup(radiusM, user.id)
  return c.json({ id, total, radius: radiusM })
})

/**
 * POST /admin/dedup/:id/stop
 * Signals a running job to stop gracefully.
 */
admin.post('/dedup/:id/stop', authMiddleware, adminMiddleware, (c) => {
  const job = registry.get(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })
  job.stop()
  return c.json({ ok: true })
})

/**
 * GET /admin/dedup/:id
 * Returns the current snapshot (REST polling fallback).
 */
admin.get('/dedup/:id', authMiddleware, adminMiddleware, (c) => {
  const job = registry.get(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })
  return c.json(job.snapshot())
})

/**
 * GET /admin/dedup/:id/stream?ticket=
 * Server-Sent Events stream of live stats. Auth by a single-use ticket from
 * POST /admin/stream-ticket because EventSource cannot set custom headers.
 */
admin.get('/dedup/:id/stream', ticketMiddleware, adminMiddleware, (c) => {
  const job = registry.get(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })

  return streamSSE(c, async (stream) => {
    let unsub: () => void = () => {}
    let resolveDone: () => void = () => {}

    stream.onAbort(() => {
      unsub?.()
      resolveDone?.()
    })

    await new Promise<void>((resolve) => {
      resolveDone = resolve
      unsub = job.subscribe(async (s) => {
        try {
          await stream.writeSSE({ event: 'stats', data: JSON.stringify(s) })
        } catch (_) {
          // client disconnected
        }
        if (s.state === 'finished' || s.state === 'stopped' || s.state === 'error') {
          resolve()
        }
      })
    })

    unsub?.()
  })
})

/**
 * GET /admin/dedup
 * History of past jobs.
 */
admin.get('/dedup', authMiddleware, adminMiddleware, async (c) => {
  const jobs = await dao.dedup.listJobs(20)
  return c.json({ list: jobs })
})

/**
 * POST /admin/imports
 * Upload a KML/KMZ file and create locations attributed to the chosen user.
 *
 * formData @param {File} file
 * formData @param {string} assignee - Optional - target username (defaults to 'a2urbex')
 * formData @param {number} sourceId - source written on the imported locations
 * formData @param {string} categoryId - Optional - category to attach to imported locations
 * formData @param {string} overwriteDuplicates - 'true' to update existing matches by name+coords
 * formData @param {string} createFavoritesList - 'true' to create a favorite list named after the file
 */
admin.post('/imports', authMiddleware, adminMiddleware, async (c) => {
  const uploader = c.get('user')
  const body: any = await c.req.parseBody()

  const file: File | undefined = body.file
  if (!file || typeof file === 'string') throw new HTTPException(400, { message: 'Missing file' })

  const filename = file.name
  const lower = filename.toLowerCase()
  if (!lower.endsWith('.kml') && !lower.endsWith('.kmz')) {
    throw new HTTPException(400, { message: 'Only .kml and .kmz files are supported' })
  }

  const rawAssignee = body.assignee ? body.assignee.toString() : ''
  const categoryId = body.categoryId ? parseInt(body.categoryId) : null
  const overwriteDuplicates = body.overwriteDuplicates === 'true' || body.overwriteDuplicates === '1'
  const createFavoritesList = body.createFavoritesList === 'true' || body.createFavoritesList === '1'

  // 'a2urbex' (and empty) means platform-owned → no user_id on the locations.
  const isPlatform = !rawAssignee || rawAssignee.toLowerCase() === 'a2urbex'
  let assigneeId: number | null = null
  if (!isPlatform) {
    const u = await dao.user.getByUsername(rawAssignee)
    if (!u) throw new HTTPException(400, { message: `Assignee user '${rawAssignee}' not found` })
    assigneeId = u.id
  }

  const source = parseInt(body.sourceId) ? await dao.source.getById(parseInt(body.sourceId)) : null
  if (!source) throw new HTTPException(400, { message: 'Pick a source' })

  const jobId = randomUUID()
  await dao.importJob.create(jobId, filename, file.size, categoryId, assigneeId, uploader.id, {
    overwriteDuplicates,
    createFavoritesList,
    platform: isPlatform,
  }, source.id)

  let inserted = 0
  let skipped = 0
  let updated = 0
  let favoriteId: number | null = null

  try {
    const placemarks = await importService.parse(filename, file)

    if (createFavoritesList && placemarks.length) {
      const favName = filename.replace(/\.(kml|kmz)$/i, '').slice(0, 80) || 'Imported'
      const add = await dao.favorite.add(favName)
      favoriteId = add.insertId
      // Favorites need at least one owning user; for platform imports we
      // attach the uploader so the list can be reached & shared from the admin UI.
      await dao.favorite.addUser(favoriteId!, assigneeId ?? uploader.id)
    }

    for (const p of placemarks) {
      const existing = await dao.location.findNearbyByName(p.name, p.lat, p.lon)
      if (existing) {
        if (overwriteDuplicates) {
          const localImage = p.imageUrl ? await utils.downloadImage(p.imageUrl, config.path.location) : null
          await dao.location.updateCoreFields(existing.id, p.name, p.description, p.lat, p.lon, categoryId, localImage,
            // spot déjà rattaché à une source : on la garde (elle sert à ne pas le réimporter)
            existing.source ? null : source.name)
          updated++
          if (favoriteId) {
            const has = await dao.favorite.hasLocation(favoriteId, existing.id)
            if (!has) await dao.favorite.addLocation(favoriteId, existing.id)
          }
        } else {
          skipped++
        }
        continue
      }
      if (await dao.location.findInvalidNear(p.lat, p.lon)) {
        skipped++
        continue
      }

      const country = await geocoderService.getCountry(p.lat, p.lon).catch(() => null)
      const localImage = p.imageUrl ? await utils.downloadImage(p.imageUrl, config.path.location) : null
      const add = await dao.location.add(
        p.name,
        p.description,
        localImage as any,
        p.lat,
        p.lon,
        categoryId as any,
        country?.id ?? null,
        assigneeId,
        source.name,
      )
      inserted++
      if (favoriteId) await dao.favorite.addLocation(favoriteId, add.insertId)
    }

    await dao.importJob.finish(jobId, 'finished', placemarks.length, inserted, skipped, updated, favoriteId, null)
    reportImport(`KML ${filename}`, { inserted, skipped, updated })

    return c.json({
      id: jobId,
      total: placemarks.length,
      inserted,
      skipped,
      updated,
      favoriteId: favoriteId ? utils.encrypt(favoriteId.toString(), 'favorite') : null,
    })
  } catch (e: any) {
    const msg = e?.message || String(e)
    await dao.importJob.finish(jobId, 'error', 0, inserted, skipped, updated, favoriteId, msg)
    reportImport(`KML ${filename}`, { inserted, skipped, updated, error: msg })
    throw new HTTPException(500, { message: `Import failed: ${msg}` })
  }
})

/**
 * GET /admin/imports
 * History of past imports.
 */
admin.get('/imports', authMiddleware, adminMiddleware, async (c) => {
  const jobs = await dao.importJob.list(30)
  return c.json({ list: jobs })
})

/**
 * DELETE /admin/imports/:id
 * Delete a history entry (does not delete the imported locations).
 */
admin.delete('/imports/:id', authMiddleware, adminMiddleware, async (c) => {
  await dao.importJob.delete(c.req.param('id'))
  return c.json({ ok: true })
})

/* -------------------------------------------------------------------------- */
/* Pinterest import management                                                */
/* -------------------------------------------------------------------------- */

/**
 * POST /admin/pinterest/run
 * Starts a manual Pinterest import run. Returns the job id immediately; progress
 * is streamed over /admin/pinterest/:id/stream. 409 if a run is already running.
 */
admin.post('/pinterest/run', authMiddleware, adminMiddleware, async (c) => {
  const user = c.get('user')
  if (pinterestService.isRunning()) {
    throw new HTTPException(409, { message: 'A Pinterest run is already in progress' })
  }

  const source = await pinterestService.resolveSource()
  const id = randomUUID()
  const job = new PinterestJob(id, source.name)
  pinterestRegistry.add(job)

  await dao.pinterest.createJob(id, 'manual', source.id, user.id)

  // Fire and forget — progress is observed via SSE.
  ;(async () => {
    try {
      await pinterestService.fetch(job)
    } catch (e) {
      console.error('Pinterest job failed', e)
    } finally {
      await dao.pinterest.updateJob(
        id,
        job.state,
        job.processed,
        job.inserted,
        job.skipped,
        job.failed,
        job.error ?? null,
      )
    }
  })()

  return c.json({ id, source: source.name })
})

/**
 * GET /admin/pinterest/settings
 * Returns the current cron + source configuration.
 */
admin.get('/pinterest/settings', authMiddleware, adminMiddleware, async (c) => {
  const settings = await dao.pinterest.getSettings()
  return c.json(settings)
})

/**
 * PATCH /admin/pinterest/settings
 * Updates the daily import flag and/or assigned source (the run time is random, see service/scheduler).
 *
 * body @param {boolean} cronEnabled - Optional
 * body @param {number|null} sourceId - Optional - source assigned to imported points
 */
admin.patch('/pinterest/settings', authMiddleware, adminMiddleware, async (c) => {
  let body: any = {}
  try {
    body = await c.req.json()
  } catch (_) {
    /* empty body allowed */
  }

  const patch: { cronEnabled?: boolean; sourceId?: number | null } = {}
  if (body.cronEnabled !== undefined) patch.cronEnabled = !!body.cronEnabled
  if (body.sourceId !== undefined) {
    patch.sourceId = body.sourceId === null || body.sourceId === '' ? null : parseInt(body.sourceId)
  }

  await dao.pinterest.updateSettings(patch)
  const settings = await dao.pinterest.getSettings()
  return c.json(settings)
})

/**
 * GET /admin/pinterest
 * History of past runs + current settings + live running flag.
 */
admin.get('/pinterest', authMiddleware, adminMiddleware, async (c) => {
  const list = await dao.pinterest.listJobs(20)
  const settings = await dao.pinterest.getSettings()
  return c.json({ list, settings, running: pinterestService.isRunning() })
})

/**
 * POST /admin/pinterest/:id/stop
 * Signals a running job to stop gracefully (checked between pins).
 */
admin.post('/pinterest/:id/stop', authMiddleware, adminMiddleware, (c) => {
  const job = pinterestRegistry.get(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })
  job.stop()
  return c.json({ ok: true })
})

/**
 * GET /admin/pinterest/:id/stream?ticket=
 * Server-Sent Events stream of live stats. Auth by a single-use ticket from
 * POST /admin/stream-ticket because EventSource cannot set custom headers.
 */
admin.get('/pinterest/:id/stream', ticketMiddleware, adminMiddleware, (c) => {
  const job = pinterestRegistry.get(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })

  return streamSSE(c, async (stream) => {
    let unsubStats: () => void = () => {}
    let unsubLogs: () => void = () => {}
    let resolveDone: () => void = () => {}

    stream.onAbort(() => {
      unsubStats?.()
      unsubLogs?.()
      resolveDone?.()
    })

    await new Promise<void>((resolve) => {
      resolveDone = resolve

      // Replay buffered logs + stream new ones as 'log' events.
      unsubLogs = job.subscribeLogs(async (line) => {
        try {
          await stream.writeSSE({ event: 'log', data: line })
        } catch (_) {
          // client disconnected
        }
      })

      unsubStats = job.subscribe(async (s) => {
        try {
          await stream.writeSSE({ event: 'stats', data: JSON.stringify(s) })
        } catch (_) {
          // client disconnected
        }
        if (s.state === 'finished' || s.state === 'stopped' || s.state === 'error') {
          resolve()
        }
      })
    })

    unsubStats?.()
    unsubLogs?.()
  })
})

/**
 * GET /admin/pinterest/:id
 * Returns the current snapshot (REST polling fallback).
 */
admin.get('/pinterest/:id', authMiddleware, adminMiddleware, (c) => {
  const job = pinterestRegistry.get(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })
  return c.json(job.snapshot())
})

/**
 * DELETE /admin/pinterest/:id
 * Delete a history entry (does not delete the imported locations).
 */
admin.delete('/pinterest/:id', authMiddleware, adminMiddleware, async (c) => {
  await dao.pinterest.deleteJob(c.req.param('id'))
  return c.json({ ok: true })
})

/**
 * POST /admin/notify
 * @description Send a push notification to a channel
 *
 * body @param {string} channel - admin_system | users_news | outings
 * body @param {'all'|'admins'|'user'} audience
 * body @param {string} userId - Encoded user id, when audience is 'user'
 * body @param {string} title
 * body @param {string} body - Optional
 * body @param {string} url - Optional, relative app path
 */
/**
 * GET /admin/importers
 * @description Standalone importers (Commons, Wikidata, Flickr) with their running / last job
 */
admin.get('/importers', authMiddleware, adminMiddleware, (c) => c.json(listImporters()))

/**
 * GET /admin/schedule
 * @description Next random run of each daily task (Pinterest, importers, dedup) and its last result
 */
admin.get('/schedule', authMiddleware, adminMiddleware, (c) => c.json(getSchedule()))

/**
 * POST /admin/importers/:key/run
 * body @param {boolean} dryRun - count only, nothing written
 * body @param {number} limit - Optional - max points to import
 * body @param {object} args - Optional - importer options (country, category, tags, since)
 *
 * @returns {{id: string}} job id, progress on /admin/importers/jobs/:id/stream
 */
admin.post('/importers/:key/run', authMiddleware, adminMiddleware, async (c) => {
  const { dryRun, limit, args } = await c.req.json()
  const lim = Number(limit) > 0 ? Math.min(Number(limit), 100000) : null
  try {
    const job = startImport(c.req.param('key'), !!dryRun, lim, args && typeof args === 'object' ? args : {})
    return c.json({ id: job.id })
  } catch (e: any) {
    throw new HTTPException(409, { message: e.message })
  }
})

/**
 * POST /admin/importers/jobs/:id/stop
 */
admin.post('/importers/jobs/:id/stop', authMiddleware, adminMiddleware, (c) => {
  const job = getImportJob(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })
  if (job.state === 'running') job.aborted = true
  return c.json({})
})

/**
 * GET /admin/importers/jobs/:id/stream?ticket=
 * @description SSE: 'log' lines and 'stats' snapshots until the job ends
 */
admin.get('/importers/jobs/:id/stream', ticketMiddleware, adminMiddleware, (c) => {
  const job = getImportJob(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })

  return streamSSE(c, async (stream) => {
    let unsubStats = () => {}
    let unsubLogs = () => {}
    let done = () => {}
    stream.onAbort(() => {
      unsubStats()
      unsubLogs()
      done()
    })
    // writes are chained so the final 'Done' log and stats are flushed before the stream closes
    let queue: Promise<unknown> = Promise.resolve()
    const send = (event: string, data: string) => (queue = queue.then(() => stream.writeSSE({ event, data })).catch(() => {}))
    await new Promise<void>((resolve) => {
      done = resolve
      unsubLogs = job.subscribeLogs((line) => send('log', line)) as any
      unsubStats = job.subscribe((s) => {
        send('stats', JSON.stringify(s))
        if (s.state !== 'running') queue.then(() => resolve())
      }) as any
    })
    await queue
    unsubStats()
    unsubLogs()
  })
})

/**
 * GET /admin/images/stats
 * @returns {{disk: {total, free, used}, images: {bytes, count}, orphans: {bytes, count}, last: {at, processed, failed, savedBytes, totalSavedBytes} | null}} bytes
 */
admin.get('/images/stats', authMiddleware, adminMiddleware, async (c) => c.json(await getImageStats()))

/**
 * POST /admin/images/optimize
 * @description Resize and recompress the stored images, each original is deleted once its row points to the new file
 * body @param {boolean} dryRun - Optional - only `false` writes anything
 * @returns {{id: string}} progress on /admin/images/jobs/:id/stream
 */
admin.post('/images/optimize', authMiddleware, adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    return c.json({ id: startOptimize(body?.dryRun !== false).job.id })
  } catch (e: any) {
    throw new HTTPException(409, { message: e.message })
  }
})

const imageJob = (c: any) => {
  const job = getImageJob(c.req.param('id'))
  if (!job) throw new HTTPException(404, { message: 'Job not found' })
  return job
}

admin.get('/images/jobs/:id', authMiddleware, adminMiddleware, (c) => c.json(imageJob(c).snapshot()))

admin.post('/images/jobs/:id/stop', authMiddleware, adminMiddleware, (c) => {
  imageJob(c).aborted = true
  return c.json({ ok: true })
})

/**
 * GET /admin/images/jobs/:id/stream?ticket=
 * @description SSE 'stats' snapshots until the job ends
 */
admin.get('/images/jobs/:id/stream', ticketMiddleware, adminMiddleware, (c) => {
  const job = imageJob(c)
  return streamSSE(c, async (stream) => {
    let unsub = () => {}
    let done = () => {}
    stream.onAbort(() => {
      unsub()
      done()
    })
    let queue: Promise<unknown> = Promise.resolve()
    await new Promise<void>((resolve) => {
      done = resolve
      unsub = job.subscribe((s) => {
        queue = queue.then(() => stream.writeSSE({ event: 'stats', data: JSON.stringify(s) })).catch(() => {})
        if (s.state !== 'running') queue.then(() => resolve())
      })
    })
    await queue
    unsub()
  })
})

/**
 * POST /admin/images/orphans/delete
 * @description Delete the files of img/locations and img/users that no row references
 * body @param {true} confirm
 * @returns {{deleted: number, freedBytes: number}}
 */
admin.post('/images/orphans/delete', authMiddleware, adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  if (body?.confirm !== true) throw new HTTPException(400, { message: 'Confirmation required' })
  try {
    return c.json(await deleteOrphans())
  } catch (e: any) {
    throw new HTTPException(409, { message: e.message })
  }
})

/**
 * GET /admin/notify/users
 * @description Users with at least one device subscribed to push
 *
 * @returns {{id: string, username: string, image: string, devices: number}[]}
 */
admin.get('/notify/users', authMiddleware, adminMiddleware, async (c) => {
  const rows = await dao.push.getSubscribedUsers()
  return c.json(
    rows.map((u: any) => ({
      id: utils.encrypt(u.id.toString(), 'user'),
      username: u.username,
      image: utils.getImageUrl(u.image),
      devices: Number(u.devices),
    })),
  )
})

admin.post('/notify', authMiddleware, adminMiddleware, async (c) => {
  const { channel, audience, title, body, url, userId } = await c.req.json()
  if (!CHANNELS[channel as Channel]) throw new HTTPException(400, { message: 'Unknown channel' })
  if (typeof title !== 'string' || !title.trim()) throw new HTTPException(400, { message: 'Title required' })

  let userIds: number[] | undefined
  // A specific user: sent to all their devices, whatever their channel preferences
  const target = audience === 'user' && userId ? parseInt(utils.decrypt(userId, 'user')) : null
  if (audience === 'user' && !target) throw new HTTPException(400, { message: 'Pick a user' })
  if (target) userIds = [target]
  else if (audience === 'admins') {
    const users = await dao.push.getActiveUsers()
    userIds = users.filter((u: any) => String(u.roles).includes('ROLE_ADMIN')).map((u: any) => u.id)
  }

  const safeUrl = typeof url === 'string' && url.startsWith('/') ? url : '/'
  const res = await notify(channel, { title: title.slice(0, 120), body: String(body || '').slice(0, 300), url: safeUrl }, userIds, !!target)
  return c.json(res)
})

/**
 * POST /admin/stream-ticket
 * @description Single-use ticket (60 s) to open one SSE stream: ?ticket=...
 */
admin.post('/stream-ticket', authMiddleware, adminMiddleware, (c) => c.json(issueTicket(c.get('user') as any)))

// ===== Sauvegardes =====
// Chaque téléchargement redemande le mot de passe du compte, 3 téléchargements par heure et par admin.
const confirmDownload = async (c: any, what: string) => {
  const user = c.get('user')
  let body: any = {}
  try {
    body = await c.req.json()
  } catch (_) {
    /* corps vide : mot de passe manquant */
  }
  if (typeof body.password !== 'string' || !body.password) throw new HTTPException(400, { message: 'Password required' })
  // essais de mot de passe limités à part, pour qu'une faute de frappe ne consomme pas un téléchargement
  hit(`backup-pw:${user.id}`, 5, 15 * 60_000)
  const current = await dao.user.getPassword(user.id)
  const match = current && (await bcrypt.compare(config.password.secret + body.password, current.password))
  if (!match) {
    console.warn(`[backup] wrong password user=${user.id} email=${user.email} target=${what}`)
    logActivity(c, user.id, 'backup_password_failed', { type: 'backup', label: what })
    throw new HTTPException(403, { message: 'Invalid password' })
  }
  hit(`backup-dl:${user.id}`, 3, 3600_000)
  console.log(`[backup] download user=${user.id} email=${user.email} target=${what} at=${new Date().toISOString()}`)
  logActivity(c, user.id, 'backup_download', { type: 'backup', label: what })
  // à appeler si la sauvegarde n'a pas pu démarrer : l'échec ne compte pas dans les 3 par heure
  return () => refund(`backup-dl:${user.id}`)
}

const sendFile = (c: any, stream: Readable, filename: string, type: string, size?: number) => {
  c.header('Content-Type', type)
  c.header('Content-Disposition', `attachment; filename="${filename}"`)
  c.header('Cache-Control', 'no-store')
  if (size) c.header('Content-Length', String(size))
  return c.body(Readable.toWeb(stream) as any)
}

const startOr500 = async <T>(start: () => Promise<T>, onFail: () => void): Promise<T> => {
  try {
    return await start()
  } catch (e: any) {
    onFail()
    if (e?.notFound) throw new HTTPException(404, { message: e.message })
    throw new HTTPException(500, { message: 'Backup failed, see server logs' })
  }
}

// Familles d'actions du journal (filtre du fil)
// Fil principal : ce qui compte (connexions, comptes, spots, listes, amis, admin). Les échecs (connexion, mot de passe)
// vont dans l'onglet Security ; les explorations ne sont plus journalisées (anciennes lignes masquées).
const NOISE = ['exploration_start', 'exploration_end', 'exploration_reset']
const ACTIVITY_GROUPS: Record<string, string[]> = {
  accounts: ['session', 'login', 'register', 'password_forgot', 'password_reset', 'password_change', 'profile_update'],
  spots: ['location_add', 'location_edit', 'location_delete', 'location_status', 'note_save', 'note_delete'],
  social: ['list_create', 'list_delete', 'list_leave', 'list_add', 'list_remove', 'list_add_many', 'list_share', 'list_unshare', 'list_invite', 'friend_request', 'friend_accept', 'friend_decline', 'friend_cancel', 'friend_remove'],
  admin: ['admin_action', 'admin_roles', 'admin_approve', 'admin_suspend', 'admin_reject', 'admin_user_delete', 'backup_download'],
  // onglet à part, jamais dans le fil principal
  security: SECURITY_ACTIONS,
}
const HIDDEN_FROM_FEED = [...SECURITY_ACTIONS, ...NOISE]

/**
 * GET /admin/activity
 * @description Activity log, newest first
 * query @param {string} before - Optional - ISO date of the last row received
 * query @param {number} beforeId - Optional - id of the last row received
 * query @param {number} limit - Optional - default 50, max 100
 * query @param {string} user - Optional - user encoded id
 * query @param {string} group - Optional - accounts | spots | social | admin | security (security_* rows only appear there)
 * query @param {string} ip - Optional - only this IP
 * @returns {{ list: Activity[], next: { before: string, beforeId: number } | null }}
 */
admin.get('/activity', authMiddleware, adminMiddleware, async (c) => {
  const q = c.req.query()
  const limit = Math.min(100, Math.max(1, parseInt(q.limit) || 50))
  const before = q.before ? new Date(q.before) : null
  if (before && isNaN(before.getTime())) throw new HTTPException(400, { message: 'Invalid date' })
  const userId = q.user ? parseInt(utils.decrypt(q.user, 'user')) : null
  if (q.user && !Number.isFinite(userId)) throw new HTTPException(400, { message: 'Invalid user' })
  const actions = q.group ? ACTIVITY_GROUPS[q.group] : null
  if (q.group && !actions) throw new HTTPException(400, { message: 'Invalid group' })
  const ip = typeof q.ip === 'string' && q.ip.length <= 45 ? q.ip : null

  const rows: any[] =
    (await dao.activity.list({ before, beforeId: q.beforeId ? parseInt(q.beforeId) : null, limit, userId, actions, exclude: actions ? null : HIDDEN_FROM_FEED, ip })) || []
  const enc = (id: number | null, kind: string) => (id ? utils.encrypt(id.toString(), kind) : null)
  const list = rows.map((r) => {
    let meta: any = null
    try {
      meta = r.meta ? JSON.parse(r.meta) : null
    } catch {
      meta = null
    }
    return {
      id: r.id,
      date: r.createdAt,
      action: r.action,
      ip: r.ip,
      meta,
      actor: r.userId ? { id: enc(r.userId, 'user'), username: r.username || null, image: r.image || null, deleted: !r.username } : null,
      target: r.targetType
        ? {
            type: r.targetType,
            id: r.targetType === 'location' ? enc(r.targetId, 'location') : r.targetType === 'user' ? enc(r.targetId, 'user') : null,
            label: r.targetType === 'user' ? r.targetUsername || r.targetLabel : r.targetLabel,
            // lien seulement si la cible existe encore
            exists: r.targetType === 'location' ? !!r.locationExists : r.targetType === 'user' ? !!r.targetUsername : false,
          }
        : null,
    }
  })
  const last = rows[rows.length - 1]
  return c.json({ list, next: rows.length === limit && last ? { before: new Date(last.createdAt).toISOString(), beforeId: last.id } : null })
})

/**
 * GET /admin/spots
 * @description Spots whose name contains a text
 * query @param {string} q
 * query @param {string} whole - Optional - 1: whole word only
 */
admin.get('/spots', authMiddleware, adminMiddleware, async (c) => c.json(await searchSpots(c.req.query('q'), c.req.query('whole') === '1')))

/**
 * POST /admin/spots/delete | /admin/spots/restore
 * @description Hide spots for everyone, or bring them back. The rows stay: importers can't recreate them
 * body @param {string[]} ids
 * body @param {string} word - Searched text, for the activity log
 */
admin.post('/spots/:action{delete|restore}', authMiddleware, adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const ids = readIds(body.ids)
  const remove = c.req.param('action') === 'delete'
  const count = await (remove ? dao.location.hideMany(ids) : dao.location.unhideMany(ids))
  const word = typeof body.word === 'string' ? body.word.trim().slice(0, 100) : ''
  logActivity(c, (c.get('user') as any).id, 'admin_action', { type: 'job', label: `${remove ? 'Deleted' : 'Restored'} ${count} spot${count === 1 ? '' : 's'}${word ? ` matching "${word}"` : ''}` })
  return c.json({ count })
})

/**
 * GET /admin/backups
 * @description Nightly backups kept on the server (name, size in bytes, date)
 */
admin.get('/backups', authMiddleware, adminMiddleware, (c) => c.json(listBackups()))

/**
 * POST /admin/backups/database
 * @description Fresh gzipped dump of the whole database, streamed
 * body @param {string} password - Account password
 */
admin.post('/backups/database', authMiddleware, adminMiddleware, async (c) => {
  const undo = await confirmDownload(c, 'database')
  const stream = await startOr500(startDump, undo)
  return sendFile(c, stream, dumpName(), 'application/gzip')
})

/**
 * POST /admin/backups/images
 * @description tar.gz archive of ./img, streamed
 * body @param {string} password - Account password
 */
admin.post('/backups/images', authMiddleware, adminMiddleware, async (c) => {
  const undo = await confirmDownload(c, 'images')
  const stream = await startOr500(startImages, undo)
  return sendFile(c, stream, imagesName(), 'application/gzip')
})

/**
 * POST /admin/backups/file/:name
 * @description Download one stored nightly backup
 * body @param {string} password - Account password
 */
admin.post('/backups/file/:name', authMiddleware, adminMiddleware, async (c) => {
  const name = c.req.param('name')
  const file = backupPath(name)
  if (!file) throw new HTTPException(404, { message: 'Backup not found' })
  await confirmDownload(c, name)
  return sendFile(c, fs.createReadStream(file), name, 'application/gzip', fs.statSync(file).size)
})

/**
 * GET /admin/client-errors
 * @description JavaScript errors reported by the app, most recent first
 * query @param {string} state - Optional - open (default) | resolved
 */
admin.get('/client-errors', authMiddleware, adminMiddleware, async (c) => {
  const rows: any[] = (await dao.clientError.list(c.req.query('state') === 'resolved')) || []
  const list = rows.map(({ lastUserId, ...r }) => ({ ...r, standalone: !!r.standalone, lastUserId: lastUserId ? utils.encrypt(lastUserId.toString(), 'user') : null }))
  return c.json({ list })
})

/**
 * POST /admin/client-errors/resolve
 * @description Mark errors as resolved (they reopen if they happen again)
 * body @param {number} id - Optional - one error, otherwise all open ones
 */
admin.post('/client-errors/resolve', authMiddleware, adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const id = Number(body?.id)
  if (Number.isInteger(id) && id > 0) await dao.clientError.resolve(id)
  else await dao.clientError.resolveAll()
  return c.json(null)
})

/**
 * DELETE /admin/client-errors/resolved
 * @description Delete resolved errors
 */
admin.delete('/client-errors/resolved', authMiddleware, adminMiddleware, async (c) => {
  await dao.clientError.deleteResolved()
  return c.json(null)
})

export default admin
