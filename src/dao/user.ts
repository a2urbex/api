let db: db

const user = {
  init: (db1: db) => {
    db = db1
  },

  get: (id: number) => {
    const sql = `SELECT id, email, username, about, youtube, tiktok, instagram, image, banner, roles, last_active_at, hide_activity, is_private, pending FROM user WHERE id = ?`
    return db.query(sql, [id], 0)
  },

  exist: (email: string) => {
    const sql = `SELECT id, email, password, roles, old, username, pending FROM user WHERE email = ?`
    return db.query(sql, [email], 0)
  },

  add: (email: string, password: string, username: string, roles: string[]) => {
    const sql = `INSERT INTO user (email, password, username, roles, pending, last_active_at) VALUES (?, ?, ?, ?, 1, NOW())`
    return db.query(sql, [email, password, username, JSON.stringify(roles)])
  },

  // Nouveau mot de passe : la version de session augmente, toutes les sessions ouvertes sont coupées
  updatePassword: (id: number, password: string, old: boolean = false) => {
    const sql = `UPDATE user SET password = ?, old = ?, token_version = token_version + 1 WHERE id = ?`
    return db.query(sql, [password, old, id])
  },

  getFavoriteSearch: (ids: number[], str: string) => {
    if (!ids.length) ids.push(0)
    const sql = `SELECT id, username, image FROM user WHERE id IN (?) AND username LIKE ? AND COALESCE(pending, 0) <> 2 LIMIT 10`
    return db.query(sql, [ids, `%${str}%`])
  },
  getFriendSearch: (ids: number[], str: string) => {
    if (!ids.length) ids.push(0)
    const sql = `SELECT id, username, image FROM user WHERE id NOT IN (?) AND username LIKE ? AND COALESCE(pending, 0) <> 2 LIMIT 10`
    return db.query(sql, [ids, `%${str}%`])
  },

  getAll: () => {
    const sql = `SELECT id, image, username, email, roles, pending, last_active_at FROM user`
    return db.query(sql)
  },

  getLastActive: (id: number) => {
    return db.query(`SELECT last_active_at FROM user WHERE id = ?`, [id], 0)
  },

  touchActive: (id: number) => {
    const sql = `UPDATE user SET last_active_at = NOW() WHERE id = ?`
    return db.query(sql, [id])
  },

  setHideActivity: (id: number, hide: boolean) => {
    const sql = `UPDATE user SET hide_activity = ? WHERE id = ?`
    return db.query(sql, [hide ? 1 : 0, id])
  },

  setPrivate: (id: number, isPrivate: boolean) => {
    const sql = `UPDATE user SET is_private = ? WHERE id = ?`
    return db.query(sql, [isPrivate ? 1 : 0, id])
  },

  getByUsername: (username: string) => {
    const sql = `SELECT id, username FROM user WHERE username = ?`
    return db.query(sql, [username], 0)
  },

  getTokenVersion: (id: number) => {
    const sql = `SELECT token_version FROM user WHERE id = ?`
    return db.query(sql, [id], 0)
  },

  getRoles: (id: number) => {
    const sql = `SELECT roles, token_version, pending FROM user WHERE id = ?`
    return db.query(sql, [id], 0)
  },

  updateRoles: (id: number, roles: string[]) => {
    const sql = `UPDATE user SET roles = ? WHERE id = ?`
    return db.query(sql, [JSON.stringify(roles), id])
  },

  updatePending: (id: number, pending: number) => {
    const sql = `UPDATE user SET pending = ? WHERE id = ?`
    return db.query(sql, [pending, id])
  },

  delete: (id: number) => {
    const sql = `DELETE FROM user WHERE id = ?`
    return db.query(sql, [id])
  },

  update: (
    id: number,
    about: string,
    youtube: string,
    tiktok: string,
    instagram: string,
    image: string | null = null,
    banner: string | null = null
  ) => {
    let extraSql: string = ''
    const extraParams: string[] = []

    if (image) {
      extraSql += ', image = ?'
      extraParams.push(image)
    }
    if (banner) {
      extraSql += ', banner = ?'
      extraParams.push(banner)
    }

    const sql = `UPDATE user SET about = ?, youtube = ?, tiktok = ?, instagram = ?${extraSql} WHERE id = ?`
    return db.query(sql, [about, youtube, tiktok, instagram, ...extraParams, id])
  },

  getPassword: (id: number) => {
    const sql = `SELECT password FROM user WHERE id = ?`
    return db.query(sql, [id], 0)
  },

  getDefaultCountry: (id: number) => {
    const sql = `SELECT default_country FROM user WHERE id = ?`
    return db.query(sql, [id], 0)
  },

  setDefaultCountry: (id: number, code: string | null) => {
    const sql = `UPDATE user SET default_country = ? WHERE id = ?`
    return db.query(sql, [code, id])
  },
}

export default user
