import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'crypto'

import config from 'config'
import dao from 'dao'
import utils, { IMAGE_MAX_SIDE } from '@core/utils'
import type { ImageRef } from '../dao/image'

const IMG_ROOT = 'img'
const STATE_FILE = '.images-state.json'
// un envoi en cours a déjà écrit son fichier mais pas encore la base
const ORPHAN_MIN_AGE = 60 * 60 * 1000

type State = 'running' | 'done' | 'stopped' | 'error'
type LastRun = { at: string; processed: number; failed: number; savedBytes: number; totalSavedBytes: number }
type DiskFile = { path: string; size: number; mtime: number }

const listFiles = async (): Promise<DiskFile[]> => {
  const files: DiskFile[] = []
  if (!(await fs.exists(IMG_ROOT))) return files
  for await (const rel of new Bun.Glob(`${IMG_ROOT}/**/*`).scan({ onlyFiles: true })) {
    const st = await fs.stat(rel).catch(() => null)
    if (st) files.push({ path: '/' + rel, size: st.size, mtime: st.mtimeMs })
  }
  return files
}

const findOrphans = (files: DiskFile[], refs: Map<string, unknown>) => {
  const dirs = [config.path.location, config.path.user].map((d) => `/${d.replace(/^\/+|\/+$/g, '')}/`)
  const before = Date.now() - ORPHAN_MIN_AGE
  return files.filter((f) => f.mtime < before && dirs.some((d) => f.path.startsWith(d)) && !refs.has(f.path))
}

const sum = (files: DiskFile[]) => ({ bytes: files.reduce((n, f) => n + f.size, 0), count: files.length })

const lastRun = (): Promise<LastRun | null> => Bun.file(STATE_FILE).json().catch(() => null)

export const getStats = async () => {
  const { blocks, bfree, bavail, bsize } = await fs.statfs((await fs.exists(IMG_ROOT)) ? IMG_ROOT : '.')
  const files = await listFiles()
  return {
    disk: { total: blocks * bsize, free: bavail * bsize, used: (blocks - bfree) * bsize },
    images: sum(files),
    orphans: sum(findOrphans(files, await dao.image.references())),
    last: await lastRun(),
  }
}

export class ImageJob {
  id = randomUUID()
  state: State = 'running'
  total = 0
  processed = 0
  failed = 0
  savedBytes = 0
  error: string | null = null
  aborted = false
  private listeners = new Set<(s: ReturnType<ImageJob['snapshot']>) => void>()
  private lastEmit = 0

  constructor(public dryRun: boolean) {}

  snapshot() {
    const { id, state, dryRun, total, processed, failed, savedBytes, error } = this
    return { id, state, dryRun, total, processed, failed, savedBytes, error }
  }

  subscribe(fn: (s: ReturnType<ImageJob['snapshot']>) => void) {
    this.listeners.add(fn)
    fn(this.snapshot())
    return () => this.listeners.delete(fn)
  }

  emit(force = true) {
    if (!force && Date.now() - this.lastEmit < 500) return
    this.lastEmit = Date.now()
    const s = this.snapshot()
    for (const fn of this.listeners) fn(s)
  }
}

const jobs = new Map<string, ImageJob>()
let current: ImageJob | null = null

export const getJob = (id: string) => jobs.get(id)
const isRunning = () => current?.state === 'running'

const optimizeFile = async (from: string, refs: ImageRef[], dryRun: boolean) => {
  const file = from.slice(1)
  const src = await Bun.file(file).bytes()
  const meta = await new Bun.Image(src).metadata()
  if (meta.format === 'webp' && Math.max(meta.width, meta.height) <= IMAGE_MAX_SIDE) return 0
  const out = await utils.optimizeImage(src)
  if (out.length >= src.length) return 0
  if (dryRun) return src.length - out.length

  const dest = `${path.posix.dirname(file)}/${utils.generateRandomString(16)}.webp`
  await fs.writeFile(dest, out)
  try {
    const written = await Bun.file(dest).bytes()
    const check = await new Bun.Image(written).metadata()
    if (Buffer.compare(written, out) !== 0 || check.format !== 'webp' || !check.width) throw new Error('written file is invalid')
    await new Bun.Image(written).resize(8, 8).bytes()
  } catch (e) {
    await fs.unlink(dest).catch(() => {})
    throw e
  }

  let updated = 0
  for (const ref of refs) if (await dao.image.replace(ref, from, '/' + dest)) updated++
  // lignes modifiées entre-temps (nouvelle photo) : l'original ne nous appartient plus
  if (!updated) {
    await fs.unlink(dest)
    return 0
  }
  await fs.unlink(file)
  return src.length - out.length
}

const run = async (job: ImageJob) => {
  const before = (await lastRun())?.totalSavedBytes ?? 0
  const saveRun = async () => {
    if (job.dryRun || !job.processed) return
    const { processed, failed, savedBytes } = job
    const last: LastRun = { at: new Date().toISOString(), processed, failed, savedBytes, totalSavedBytes: before + savedBytes }
    await fs.writeFile(STATE_FILE, JSON.stringify(last)).catch((e) => console.error(`[images] ${STATE_FILE}: ${e.message}`))
  }
  try {
    const files = await listFiles()
    const onDisk = new Set(files.map((f) => f.path))
    const refs = await dao.image.references()
    const todo = [...refs.keys()].filter((p) => onDisk.has(p))
    job.total = todo.length
    job.emit()

    for (const p of todo) {
      if (job.aborted) break
      try {
        job.savedBytes += await optimizeFile(p, refs.get(p)!, job.dryRun)
      } catch (e) {
        job.failed++
        console.error(`[images] ${p}: ${e instanceof Error ? e.message : e}`)
      }
      job.processed++
      // un déploiement coupe le job : le gain déjà obtenu reste compté
      if (job.processed % 100 === 0) await saveRun()
      job.emit(false)
    }
    job.state = job.aborted ? 'stopped' : 'done'
  } catch (e) {
    job.state = 'error'
    job.error = e instanceof Error ? e.message : String(e)
  } finally {
    await saveRun()
    job.emit()
  }
}

export const startOptimize = (dryRun: boolean) => {
  if (isRunning()) throw new Error('An image optimization is already running')
  const job = new ImageJob(dryRun)
  jobs.set(job.id, job)
  current = job
  const done = run(job)
  return { job, done }
}

export const deleteOrphans = async () => {
  if (isRunning()) throw new Error('Wait for the image optimization to finish')
  let deleted = 0
  let freedBytes = 0
  const refs = await dao.image.references()
  if (!refs.size) throw new Error('No image referenced in the database, refusing to delete')
  for (const f of findOrphans(await listFiles(), refs)) {
    const ok = await fs.unlink(f.path.slice(1)).then(() => true, () => false)
    if (ok) {
      deleted++
      freedBytes += f.size
    }
  }
  return { deleted, freedBytes }
}
