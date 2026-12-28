let db: db

const friend = {
  init: (db1: db) => {
    db = db1
  },

  getUserFriends: async (userId: number) => {
    const sql = `SELECT friend_id FROM friend WHERE pending = 0 AND user_id = ?`
    const result = await db.query(sql, [userId])

    if (!result) return []
    return result.map((item: any) => item.friend_id)
  },

  getUserFriendsCount: (userId: number) => {
    const sql = `SELECT COUNT(id) total FROM friend WHERE pending = 0 AND user_id = ?`
    return db.query(sql, [userId], 0)
  },

  isFriend: async (userId: number, friendId: number) => {
    const sql = `SELECT id, pending FROM friend WHERE user_id = ? AND friend_id = ?`
    const result = await db.query(sql, [userId, friendId], 0)
    if (!result) return 'notFriend'
    return result.pending ? 'pending' : 'friend'
  },

  getPendingUsers: async (userId: number) => {
    const sql = `SELECT u.id, u.username, u.image FROM friend f INNER JOIN user u ON u.id = f.friend_id WHERE f.pending = 1 AND f.user_id = ?`
    return db.query(sql, [userId])
  },
  getWaitingUsers: async (userId: number) => {
    const sql = `SELECT u.id, u.username, u.image FROM friend f INNER JOIN user u ON u.id = f.user_id WHERE f.pending = 1 AND f.friend_id = ?`
    return db.query(sql, [userId])
  },
  getUsers: async (userId: number) => {
    const sql = `SELECT u.id, u.username, u.image FROM friend f INNER JOIN user u ON u.id = f.user_id WHERE f.pending = 0 AND f.friend_id = ?`
    return db.query(sql, [userId])
  },

  enableFriend: async (userId: number, friendId: number) => {
    const sql = `UPDATE friend SET pending = 0 WHERE user_id = ? AND friend_id = ?`
    return db.query(sql, [userId, friendId])
  },

  addFriend: async (userId: number, friendId: number, pending: boolean) => {
    const sql = `INSERT INTO friend (user_id, friend_id, pending) VALUES (?, ?, ?)`
    return db.query(sql, [userId, friendId, pending])
  },

  /**
   * Fil d'activité des amis : points ajoutés + statuts posés (journal location_visit), du plus récent au plus ancien.
   * friendIds : amis acceptés qui n'ont pas masqué leur activité. scope : points visibles par le lecteur (null = tous, superuser).
   * Chaque branche s'appuie sur un index (user_id, date) et est déjà limitée avant l'union.
   */
  getActivity: async (friendIds: number[], scope: number[] | null, before: Date, limit: number) => {
    if (!friendIds.length) return []
    const scopeSql = scope ? 'AND l.user_id IN (?)' : ''
    const sql = `
      SELECT e.type, e.date, e.status, e.rating, e.reason, e.danger,
        u.id friendId, u.username friendUsername, u.image friendImage,
        l.id locationId, l.name locationName, l.image locationImage, c.icon categoryIcon
      FROM (
        (SELECT 'added' type, l.date_add date, l.user_id uid, l.id lid, NULL status, NULL rating, NULL reason, 0 danger
          FROM location l
          WHERE l.user_id IN (?) AND l.date_add < ? AND l.dedup_removed_at IS NULL
          ORDER BY l.date_add DESC LIMIT ?)
        UNION ALL
        (SELECT 'status' type, v.created_at date, v.user_id uid, v.location_id lid, v.status, v.rating, v.invalid_reason reason, v.danger
          FROM location_visit v
          JOIN location l ON l.id = v.location_id
          WHERE v.user_id IN (?) AND v.created_at < ? AND l.dedup_removed_at IS NULL ${scopeSql}
          ORDER BY v.created_at DESC LIMIT ?)
      ) e
      JOIN user u ON u.id = e.uid
      JOIN location l ON l.id = e.lid
      LEFT JOIN category c ON c.id = l.category_id
      ORDER BY e.date DESC
      LIMIT ?
    `
    const params = [friendIds, before, limit, friendIds, before, ...(scope ? [scope] : []), limit, limit]
    return db.query(sql, params)
  },

  // amis acceptés qui partagent leur activité (hide_activity = 0)
  getActiveFriends: async (userId: number) => {
    const sql = `SELECT f.friend_id FROM friend f INNER JOIN user u ON u.id = f.friend_id WHERE f.pending = 0 AND f.user_id = ? AND u.hide_activity = 0`
    const result = await db.query(sql, [userId])
    if (!result) return []
    return result.map((item: any) => item.friend_id)
  },

  deleteFriend: async (userId: number, friendId: number) => {
    const sql = `DELETE FROM friend WHERE user_id = ? AND friend_id = ?`
    return db.query(sql, [userId, friendId])
  },
}

export default friend
