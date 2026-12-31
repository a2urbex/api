import { afterAll, expect, spyOn, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

// img/ et backups/ dans un dossier temporaire, base simulée en mémoire
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a2u-images-'))
const prevCwd = process.cwd()
process.env.BACKUP_DIR = path.join(root, 'backups')
const { default: config } = await import('config')
const { default: dao } = await import('dao')
const { default: utils, IMAGE_MAX_SIDE } = await import('@core/utils')
const images = await import('./images')
process.chdir(root)
Object.assign(config.path, { location: 'img/locations', user: 'img/users' })
for (const d of ['img/locations', 'img/users', 'img/chat']) fs.mkdirSync(d, { recursive: true })
const logs = spyOn(console, 'error').mockImplementation(() => {})
afterAll(() => {
  process.chdir(prevCwd)
  fs.rmSync(root, { recursive: true, force: true })
  logs.mockRestore()
})

const rows = new Map<string, string>()
let refuse = new Set<string>()
;(dao as any).image = {
  references: async () => {
    const refs = new Map<string, any[]>()
    for (const [key, p] of rows) {
      const [table, column, id] = key.split('.')
      refs.set(p, [...(refs.get(p) ?? []), { table, column, id: Number(id) }])
    }
    return refs
  },
  replace: async (ref: any, from: string, to: string) => {
    const key = `${ref.table}.${ref.column}.${ref.id}`
    if (refuse.has(key) || rows.get(key) !== from) return false
    rows.set(key, to)
    return true
  },
}

const bytes = (...parts: (Uint8Array | string | number[])[]) => {
  const list = parts.map((p) => (typeof p === 'string' ? Uint8Array.from(p, (ch) => ch.charCodeAt(0)) : Uint8Array.from(p)))
  const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0))
  list.reduce((at, p) => (out.set(p, at), at + p.length), 0)
  return out
}
const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]

const png = (w: number, h: number) => {
  const raw = new Uint8Array((w * 3 + 1) * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * (w * 3 + 1) + 1 + x * 3
      raw[i] = (x * 255) / w
      raw[i + 1] = (y * 255) / h
      raw[i + 2] = (x ^ y) & 255
    }
  const chunk = (type: string, data: Uint8Array | number[]) => {
    const body = bytes(type, data)
    return bytes(u32(body.length - 4), body, u32((zlib as any).crc32(body)))
  }
  return bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], chunk('IHDR', [...u32(w), ...u32(h), 8, 2, 0, 0, 0]), chunk('IDAT', new Uint8Array(zlib.deflateSync(raw))), chunk('IEND', []))
}
const jpeg = (w: number, h: number) => (new Bun.Image(png(w, h)) as any).jpeg({ quality: 95 }).bytes() as Promise<Uint8Array>
const exists = (p: string) => fs.existsSync(p.slice(1))
const meta = async (p: string) => new Bun.Image(fs.readFileSync(p.slice(1))).metadata()
const old = (p: string) => fs.utimesSync(p.slice(1), new Date(Date.now() - 2 * 3600e3), new Date(Date.now() - 2 * 3600e3))

test('optimizeImage : WebP, côté long ramené à la limite, jamais agrandi', async () => {
  const big = await utils.optimizeImage(png(2400, 1200))
  expect(await new Bun.Image(big).metadata()).toEqual({ width: IMAGE_MAX_SIDE, height: IMAGE_MAX_SIDE / 2, format: 'webp' })
  const small = await utils.optimizeImage(await jpeg(300, 200))
  expect(await new Bun.Image(small).metadata()).toEqual({ width: 300, height: 200, format: 'webp' })
})

test('saveImage : signature vérifiée, métadonnées EXIF retirées', async () => {
  const src = await jpeg(800, 600)
  const tiff = bytes('MM\0*\0\0\0\x08\0\x01\x01\x0e\0\x02\0\0\0\x0b\0\0\0\x1a\0\0\0\0SECRET-GPS\0')
  const withExif = bytes(src.subarray(0, 2), [0xff, 0xe1, 0, tiff.length + 8], 'Exif\0\0', tiff, src.subarray(2))
  expect(new TextDecoder('latin1').decode(withExif)).toContain('SECRET-GPS')

  const p = await utils.saveImage(new File([withExif], 'a.jpg', { type: 'image/jpeg' }), config.path.user)
  expect(p).toMatch(/^\/img\/users\/[a-z0-9]{16}\.webp$/)
  expect(fs.readFileSync(p.slice(1), 'latin1')).not.toContain('SECRET-GPS')
  expect((await meta(p)).format).toBe('webp')

  const fake = new File([new TextEncoder().encode('<svg onload=alert(1)>')], 'a.png', { type: 'image/png' })
  expect(utils.saveImage(fake, config.path.user)).rejects.toMatchObject({ status: 422 })
})

const seed = async () => {
  rows.clear()
  refuse = new Set()
  const put = (key: string, p: string, bytes: Uint8Array) => {
    fs.writeFileSync(p.slice(1), bytes)
    rows.set(key, p)
  }
  put('location.image.1', '/img/locations/big.png', png(2400, 1800))
  put('location.image_maps.1', '/img/locations/gm-map.png', png(1800, 1800))
  put('user.image.2', '/img/users/avatar.jpeg', await jpeg(1700, 1700))
  put('user.banner.2', '/img/locations/done.webp', await utils.optimizeImage(png(400, 200)))
  put('location.image.3', '/img/locations/broken.jpg', (await jpeg(1000, 1000)).subarray(0, 300))
  put('location.image.4', '/img/locations/changed.png', png(2000, 1000))
  rows.set('location.image.5', '/img/locations/not-on-this-disk.jpg')
  fs.writeFileSync('img/locations/orphan.jpg', await jpeg(50, 50))
  fs.writeFileSync('img/users/recent-upload.webp', await utils.optimizeImage(png(60, 60)))
  fs.writeFileSync('img/chat/legacy.jpeg', await jpeg(40, 40))
  for (const p of ['/img/locations/orphan.jpg', '/img/chat/legacy.jpeg', ...rows.values()]) if (exists(p)) old(p)
}

test('simulation : rien n’est écrit ni sauvegardé, gain estimé', async () => {
  await seed()
  const before = new Map(rows)
  const { job, done } = images.startOptimize(true)
  await done
  expect(job.snapshot()).toMatchObject({ state: 'done', dryRun: true, total: 6, processed: 6, failed: 1 })
  expect(job.savedBytes).toBeGreaterThan(0)
  expect(rows).toEqual(before)
  expect(fs.readdirSync('img/locations').filter((f) => f.endsWith('.webp'))).toEqual(['done.webp'])
  expect((await images.getStats()).last).toBeNull()
  expect(fs.existsSync(process.env.BACKUP_DIR!)).toBe(false)
})

test('passage réel : conversion vérifiée, base mise à jour, original supprimé ensuite', async () => {
  refuse.add('location.image.4')
  const { job, done } = images.startOptimize(false)
  expect(() => images.startOptimize(false)).toThrow('already running')
  expect(images.deleteOrphans()).rejects.toThrow('Wait')
  await done
  expect(job.snapshot()).toMatchObject({ state: 'done', dryRun: false, total: 6, processed: 6, failed: 1, error: null })

  expect(fs.existsSync(process.env.BACKUP_DIR!)).toBe(false)
  expect((await images.getStats()).last).toMatchObject({ processed: 6, failed: 1, savedBytes: job.savedBytes, totalSavedBytes: job.savedBytes })

  for (const key of ['location.image.1', 'location.image_maps.1', 'user.image.2']) {
    const p = rows.get(key)!
    expect(p).toMatch(/^\/img\/(locations|users)\/[a-z0-9]{16}\.webp$/)
    expect(Math.max((await meta(p)).width, (await meta(p)).height)).toBe(IMAGE_MAX_SIDE)
  }
  expect(exists('/img/locations/big.png') || exists('/img/locations/gm-map.png') || exists('/img/users/avatar.jpeg')).toBe(false)
  expect(rows.get('user.banner.2')).toBe('/img/locations/done.webp')
  expect(rows.get('location.image.3')).toBe('/img/locations/broken.jpg')
  expect(exists('/img/locations/broken.jpg')).toBe(true)
  expect(rows.get('location.image.4')).toBe('/img/locations/changed.png')
  expect(exists('/img/locations/changed.png')).toBe(true)
  expect(job.savedBytes).toBeGreaterThan(0)
  expect(fs.readdirSync('img/locations').filter((f) => f.endsWith('.webp'))).toHaveLength(3)

  for (const p of rows.values()) if (p !== '/img/locations/not-on-this-disk.jpg') expect(exists(p)).toBe(true)
})

test('relance : ce qui est déjà optimisé est laissé tel quel, le gain total est conservé', async () => {
  refuse = new Set()
  const before = new Map(rows)
  rows.delete('location.image.4')
  before.delete('location.image.4')
  const { job, done } = images.startOptimize(false)
  await done
  expect(job.snapshot()).toMatchObject({ state: 'done', total: 5, failed: 1, savedBytes: 0 })
  expect(rows).toEqual(before)
  const { last } = await images.getStats()
  expect(last!.savedBytes).toBe(0)
  expect(last!.totalSavedBytes).toBeGreaterThan(0)
})

test('arrêt demandé : état stopped', async () => {
  const { job, done } = images.startOptimize(true)
  job.aborted = true
  await done
  expect(job.state).toBe('stopped')
  expect(images.getJob(job.id)).toBe(job)
})

test('orphelins : seulement locations/users, anciens et absents de la base', async () => {
  const stats = await images.getStats()
  expect(stats.disk.total).toBeGreaterThan(0)
  expect(stats.disk.free).toBeGreaterThan(0)
  expect(stats.disk.used).toBeGreaterThan(0)
  const orphans = ['img/locations/orphan.jpg', 'img/locations/changed.png']
  const size = orphans.reduce((n, f) => n + fs.statSync(f).size, 0)
  expect(stats.orphans).toEqual({ count: 2, bytes: size })
  expect(stats.images.count).toBe(fs.readdirSync('img', { recursive: true }).filter((f) => fs.statSync(path.join('img', f as string)).isFile()).length)

  expect(await images.deleteOrphans()).toEqual({ deleted: 2, freedBytes: size })
  for (const f of orphans) expect(fs.existsSync(f)).toBe(false)
  expect(fs.existsSync('img/users/recent-upload.webp')).toBe(true)
  expect(fs.existsSync('img/chat/legacy.jpeg')).toBe(true)
  for (const p of rows.values()) if (p !== '/img/locations/not-on-this-disk.jpg') expect(exists(p)).toBe(true)

  rows.clear()
  expect(images.deleteOrphans()).rejects.toThrow('refusing')
})
