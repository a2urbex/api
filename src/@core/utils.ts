import { createCipheriv, createDecipheriv } from 'crypto'
import { HTTPException } from 'hono/http-exception'
import * as fs from 'node:fs/promises'

import config from 'config'

export const IMAGE_MAX_SIDE = 1600
const IMAGE_QUALITY = 80
const IMAGE_MAX_PIXELS = 100_000_000

const utils = {
  generateRandomString: (length: number, charset: string = 'abcdefghijklmnopqrstuvwxyz0123456789') => {
    const result: string[] = []
    for (let i = 0; i < length; i++) result.push(charset.charAt(Math.floor(Math.random() * charset.length)))
    return result.join('')
  },

  validator: {
    email: (str: string) => /^[^@]+@[^@]+\.[^@]+$/.test(str),
    password: (str: string) => str.length >= 8,
  },

  isAdmin: (user: User) => {
    return user.roles.includes('ROLE_ADMIN')
  },
  isSuperUser: (user: User) => {
    return user.roles.includes('ROLE_SUPERUSER') || utils.isAdmin(user)
  },

  // generate iv
  // createHash('sha512').update('string').digest('hex').substring(0, 16)
  // generate key
  // createHash('sha512').update('string').digest('hex').substring(0, 32)

  encrypt: (str: string, type: string) => {
    // @ts-ignore
    const cipher = createCipheriv(config.encryption.method, config.encryption[type], config.encryption.iv)
    return Buffer.from(cipher.update(str, 'utf8', 'hex') + cipher.final('hex')).toString('utf8')
  },

  decrypt: (str: string, type: string) => {
    const buff = Buffer.from(str, 'utf8')
    // @ts-ignore
    const decipher = createDecipheriv(config.encryption.method, config.encryption[type], config.encryption.iv)
    try {
      return decipher.update(buff.toString('utf8'), 'hex', 'utf8') + decipher.final('utf8')
    } catch (e) {
      throw new HTTPException(404, { message: 'id not found' })
    }
  },

  getImageUrl: (str: string) => {
    if (!str) return str
    if (str.indexOf('/img/') === 0) return config.apiUrl + str
    return str
  },

  getImageExtension: (type: string) => {
    const types = {
      'image/png': 'png',
      'image/jpeg': 'jpeg',
      'image/jpg': 'jpg',
    }

    return types[type]
  },

  optimizeImage: (input: Uint8Array | ArrayBuffer) =>
    new Bun.Image(input, { maxPixels: IMAGE_MAX_PIXELS })
      .resize(IMAGE_MAX_SIDE, IMAGE_MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: IMAGE_QUALITY })
      .bytes(),

  storeImage: async (input: Uint8Array | ArrayBuffer, path: string) => {
    const out = await utils.optimizeImage(input)
    const imgPath = `${path}/${utils.generateRandomString(16)}.webp`
    await fs.writeFile(imgPath, out)
    return '/' + imgPath
  },

  saveImage: async (img: any, path: string) => {
    const imgType = utils.getImageExtension(img.type)
    if (!imgType) throw new HTTPException(422, { message: 'Unauthorized image format' })

    if (typeof img?.size === 'number' && img.size > 10 * 1024 * 1024) throw new HTTPException(413, { message: 'File too large' })
    const buffer = await img.arrayBuffer()
    // le type annoncé vient du navigateur : on vérifie la signature réelle du fichier (PNG ou JPEG)
    const b = new Uint8Array(buffer.slice(0, 8))
    const isPng = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    const isJpeg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
    if (!(imgType === 'png' ? isPng : isJpeg)) throw new HTTPException(422, { message: 'Unauthorized image format' })

    const out = await utils.optimizeImage(buffer).catch(() => {
      throw new HTTPException(422, { message: 'Unreadable image' })
    })
    const imgPath = `${path}/${utils.generateRandomString(16)}.webp`
    try {
      await fs.writeFile(imgPath, out)
    } catch (e) {
      console.log(e)
      throw new HTTPException(500, { message: 'Error uploading image' })
    }

    return '/' + imgPath
  },

  // Downloads a remote image, stores it optimized and returns its relative path
  // (e.g. "/img/locations/abc123.webp"), or null if unreachable or not an image. Never throws.
  downloadImage: async (url: string, path: string): Promise<string | null> => {
    try {
      if (!/^https?:\/\//i.test(url)) return null
      const res = await fetch(url, { redirect: 'follow' })
      if (!res.ok) return null
      const buf = new Uint8Array(await res.arrayBuffer())
      if (!buf.byteLength) return null
      return await utils.storeImage(buf, path)
    } catch (_) {
      return null
    }
  },

  deleteImage: async (imgPath: string) => {
    if (imgPath?.indexOf('/img/') !== 0) return
    let path = imgPath.charAt(0) === '/' ? imgPath.substring(1) : imgPath

    const exist = await fs.exists(path)
    if (!exist) return

    try {
      await fs.unlink(path)
    } catch (e) {
      throw new HTTPException(500, { message: 'Error deleting old image' })
    }
  },
}

export default utils
