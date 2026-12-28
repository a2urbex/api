let db: db

// Erreurs JavaScript de l'app (lecture réservée aux admins)
const clientError = {
  init: (db1: db) => {
    db = db1
  },

  // même empreinte : on compte et on garde le contexte le plus récent ; une erreur résolue qui revient est rouverte
  upsert: (e: { fingerprint: string; kind: string; message: string; source: string | null; stack: string | null; userId: number | null; url: string | null; ua: string | null; version: string | null; standalone: boolean }) => {
    const sql = `INSERT INTO client_error (fingerprint, kind, message, source, stack, last_user_id, last_url, last_ua, app_version, standalone)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE count = count + 1, last_seen = NOW(), source = VALUES(source), stack = VALUES(stack),
                   last_user_id = VALUES(last_user_id), last_url = VALUES(last_url), last_ua = VALUES(last_ua),
                   app_version = VALUES(app_version), standalone = VALUES(standalone), resolved_at = NULL`
    return db.query(sql, [e.fingerprint, e.kind, e.message, e.source, e.stack, e.userId, e.url, e.ua, e.version, e.standalone ? 1 : 0])
  },

  list: (resolved: boolean) => {
    const sql = `SELECT e.id, e.kind, e.message, e.source, e.stack, e.count, e.first_seen firstSeen, e.last_seen lastSeen,
                        e.last_url lastUrl, e.last_ua lastUa, e.app_version version, e.standalone, e.resolved_at resolvedAt,
                        e.last_user_id lastUserId, u.username lastUsername
                 FROM client_error e
                 LEFT JOIN user u ON u.id = e.last_user_id
                 WHERE e.resolved_at IS ${resolved ? 'NOT NULL' : 'NULL'}
                 ORDER BY e.last_seen DESC
                 LIMIT 200`
    return db.query(sql, [])
  },

  resolve: (id: number) => db.query(`UPDATE client_error SET resolved_at = NOW() WHERE id = ?`, [id]),
  resolveAll: () => db.query(`UPDATE client_error SET resolved_at = NOW() WHERE resolved_at IS NULL`, []),
  deleteResolved: () => db.query(`DELETE FROM client_error WHERE resolved_at IS NOT NULL`, []),

  // résolues depuis 30 jours, ou plus vues depuis 90 jours
  prune: () =>
    db.query(`DELETE FROM client_error WHERE (resolved_at IS NOT NULL AND resolved_at < NOW() - INTERVAL 30 DAY) OR last_seen < NOW() - INTERVAL 90 DAY`, []),
}

export default clientError
