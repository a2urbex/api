// Sauvegardes : dump MySQL gzippé (à la demande ou chaque nuit) et archive des images.
// Les fichiers vont dans BACKUP_DIR, hors de ./img et de tout chemin servi.
import { spawn, SpawnOptions } from 'child_process'
import { createGzip } from 'zlib'
import { Readable, PassThrough } from 'stream'
import fs from 'fs'
import path from 'path'

import config from 'config'

const DUMP_BIN = process.env.MYSQLDUMP_PATH || 'mysqldump'
const KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP || '') || 14)
export const BACKUP_DIR = path.resolve(process.cwd(), process.env.BACKUP_DIR || './backups')
const IMG_DIR = 'img'

// Seuls les noms produits ici sont acceptés (pas de chemin, pas de ..)
export const BACKUP_NAME = /^a2urbex-(?:\d{4}-\d{2}-\d{2}-\d{4}\.sql|img-\d{4}-\d{2}-\d{2}-\d{4}\.tar)\.gz$/
const isImages = (name: string) => name.startsWith('a2urbex-img-')

const pad = (n: number) => String(n).padStart(2, '0')
const stamp = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
export const dumpName = (d = new Date()) => `a2urbex-${stamp(d)}.sql.gz`
export const imagesName = (d = new Date()) => `a2urbex-img-${stamp(d)}.tar.gz`

// Garde-fou : jamais de sauvegarde sous ./img
const imgRoot = path.resolve(process.cwd(), IMG_DIR)
if (BACKUP_DIR === imgRoot || BACKUP_DIR.startsWith(imgRoot + path.sep)) throw new Error('[backup] BACKUP_DIR must not be under ./img')

/**
 * Lance une commande et rend sa sortie (gzippée si demandé) une fois le premier octet reçu.
 * Échec avant tout octet (binaire absent, accès refusé…) : la promesse est rejetée, stderr est loggé.
 * Échec en cours de route : le flux renvoyé est détruit avec une erreur.
 */
type Output = Readable & { exited: Promise<number | null> }
const startProcess = (label: string, cmd: string, args: string[], opts: SpawnOptions, gzip: boolean): Promise<Output> =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = (gzip ? createGzip() : new PassThrough()) as PassThrough
    ;(out as unknown as Output).exited = new Promise((r) => child.on('close', r))
    let stderr = ''
    let started = false

    child.stderr!.on('data', (d) => (stderr = (stderr + d).slice(-4000)))
    child.on('error', (e) => {
      console.error(`[backup] ${label}: ${e.message}`)
      if (!started) reject(e)
      else out.destroy(e)
    })
    child.on('close', (code) => {
      if (code === 0) return
      console.error(`[backup] ${label} exited with code ${code}: ${stderr.trim()}`)
      const err = new Error(`${label} failed`)
      if (!started) reject(err)
      else out.destroy(err)
    })
    child.stdout!.once('data', (chunk) => {
      started = true
      child.stdout!.pause()
      out.write(chunk)
      child.stdout!.pipe(out)
      resolve(out as unknown as Output)
    })
    // client parti ou flux détruit : on arrête le processus
    out.on('close', () => {
      if (child.exitCode === null) child.kill()
    })
  })

/** Dump complet de la base, gzippé. Le mot de passe passe par MYSQL_PWD, jamais en argument. */
export const startDump = () => {
  const { host, port, user, password, database } = config.mysql
  const args = [
    '--single-transaction',
    '--quick',
    '--routines',
    '--triggers',
    '--hex-blob',
    '--default-character-set=utf8mb4',
    // sinon la restauration exige les droits SUPER ; « loose » : ignoré par MariaDB
    '--loose-set-gtid-purged=OFF',
    '--no-tablespaces',
    '--protocol=TCP',
    `--host=${host}`,
    `--port=${port}`,
    `--user=${user}`,
    database,
  ]
  return startProcess('mysqldump', DUMP_BIN, args, { env: { ...process.env, MYSQL_PWD: password } }, true)
}

/** Archive tar.gz de ./img, lancée depuis le dossier de l'API. */
export const startImages = () => {
  if (!fs.existsSync(imgRoot)) return Promise.reject(Object.assign(new Error('No images folder'), { notFound: true }))
  return startProcess('tar', 'tar', ['-czf', '-', IMG_DIR], { cwd: process.cwd() }, false)
}

/** Sauvegardes stockées, plus récente d'abord. */
export const listBackups = () => {
  if (!fs.existsSync(BACKUP_DIR)) return []
  return fs
    .readdirSync(BACKUP_DIR)
    .filter((n) => BACKUP_NAME.test(n))
    .map((name) => {
      const st = fs.statSync(path.join(BACKUP_DIR, name))
      return { name, images: isImages(name), size: st.size, date: st.mtime.toISOString() }
    })
    .sort((a, b) => (a.date < b.date ? 1 : -1))
}

/** Chemin d'une sauvegarde stockée, ou null si le nom est invalide ou absent. */
export const backupPath = (name: string) => {
  if (typeof name !== 'string' || !BACKUP_NAME.test(name)) return null
  const file = path.join(BACKUP_DIR, name)
  if (path.dirname(file) !== BACKUP_DIR || !fs.existsSync(file)) return null
  return file
}

/** Écrit dans un .part puis renomme, et ne garde que les `keep` dernières du même type. */
const store = async (name: string, start: () => Promise<Output>, keep: number) => {
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 })
  const file = path.join(BACKUP_DIR, name)
  const part = `${file}.part`
  const stream = await start()
  const ws = fs.createWriteStream(part, { mode: 0o600 })
  try {
    await new Promise<void>((resolve, reject) => {
      stream.on('error', reject)
      ws.on('error', reject)
      ws.on('finish', resolve)
      stream.pipe(ws)
    })
    // fichier complet seulement si la commande s'est terminée sans erreur
    if ((await stream.exited) !== 0) throw new Error(`${name} failed`)
  } catch (e) {
    ws.destroy()
    fs.rmSync(part, { force: true })
    throw e
  }
  fs.renameSync(part, file)

  const old = listBackups().filter((b) => b.images === isImages(name)).slice(keep)
  for (const b of old) fs.rmSync(path.join(BACKUP_DIR, b.name), { force: true })
  console.log(`[backup] nightly ${name} written${old.length ? `, ${old.length} old removed` : ''}`)
}

export const runNightlyBackup = () => store(dumpName(), startDump, KEEP)

const folderSize = (dir: string): number =>
  fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? folderSize(path.join(dir, e.name)) : e.isFile() ? fs.statSync(path.join(dir, e.name)).size : 0), 0)

/** Une seule archive d'images gardée. Reportée si elle laisserait moins de 2 Go libres : le disque plein arrêterait la base. */
export const runNightlyImages = async () => {
  if (!fs.existsSync(imgRoot)) return
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 })
  const { bavail, bsize } = fs.statfsSync(BACKUP_DIR)
  if (bavail * bsize - folderSize(imgRoot) < 2 * 1024 ** 3) throw new Error('skipped (not enough disk space)')
  await store(imagesName(), startImages, 1)
}
