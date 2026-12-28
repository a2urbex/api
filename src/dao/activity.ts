let db: db

// Journal d'activité (lecture réservée aux admins)
const activity = {
  init: (db1: db) => {
    db = db1
  },

  add: (userId: number | null, action: string, targetType: string | null, targetId: number | null, targetLabel: string | null, meta: string | null, ip: string | null) => {
    const sql = `INSERT INTO activity_log (user_id, action, target_type, target_id, target_label, meta, ip) VALUES (?, ?, ?, ?, ?, ?, ?)`
    return db.query(sql, [userId, action, targetType, targetId, targetLabel, meta, ip])
  },

  /** Page du fil, du plus récent au plus ancien ; `beforeId` départage deux lignes de la même seconde */
  list: (opts: { before: Date | null; beforeId: number | null; limit: number; userId: number | null; actions: string[] | null; exclude?: string[] | null; ip?: string | null }) => {
    const where: string[] = []
    const params: any[] = []
    if (opts.before) {
      where.push('(a.created_at < ? OR (a.created_at = ? AND a.id < ?))')
      params.push(opts.before, opts.before, opts.beforeId ?? Number.MAX_SAFE_INTEGER)
    }
    if (opts.userId) {
      where.push('a.user_id = ?')
      params.push(opts.userId)
    }
    if (opts.actions?.length) {
      where.push('a.action IN (?)')
      params.push(opts.actions)
    }
    if (opts.exclude?.length) {
      where.push('a.action NOT IN (?)')
      params.push(opts.exclude)
    }
    if (opts.ip) {
      where.push('a.ip = ?')
      params.push(opts.ip)
    }
    params.push(opts.limit)
    const sql = `
      SELECT a.id, a.created_at createdAt, a.action, a.target_type targetType, a.target_id targetId, a.target_label targetLabel,
        a.meta, a.ip, a.user_id userId, u.username, u.image,
        tu.username targetUsername, l.id locationExists
      FROM activity_log a
      LEFT JOIN user u ON u.id = a.user_id
      LEFT JOIN user tu ON a.target_type = 'user' AND tu.id = a.target_id
      LEFT JOIN location l ON a.target_type = 'location' AND l.id = a.target_id AND l.dedup_removed_at IS NULL
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT ?
    `
    return db.query(sql, params)
  },

  prune: (days: number) => {
    return db.query(`DELETE FROM activity_log WHERE created_at < NOW() - INTERVAL ? DAY`, [days])
  },
}

export default activity
