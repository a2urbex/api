let db: db

const COLUMNS = [
  ['location', 'image'],
  ['location', 'image_maps'],
  ['user', 'image'],
  ['user', 'banner'],
] as const

export type ImageRef = { table: string; column: string; id: number }

const image = {
  init: (db1: db) => {
    db = db1
  },

  references: async (): Promise<Map<string, ImageRef[]>> => {
    const sql = COLUMNS.map(([t, c]) => `SELECT '${t}' t, '${c}' c, id, ${c} p FROM ${t} WHERE ${c} LIKE '/img/%'`).join(' UNION ALL ')
    const refs = new Map<string, ImageRef[]>()
    for (const r of (await db.query(sql)) as any[]) {
      const list = refs.get(r.p) ?? []
      list.push({ table: r.t, column: r.c, id: r.id })
      refs.set(r.p, list)
    }
    return refs
  },

  replace: async (ref: ImageRef, from: string, to: string): Promise<boolean> => {
    if (!COLUMNS.some(([t, c]) => t === ref.table && c === ref.column)) throw new Error('Unknown image column')
    const res: any = await db.query(`UPDATE ${ref.table} SET ${ref.column} = ? WHERE id = ? AND ${ref.column} = ?`, [to, ref.id, from])
    return res.affectedRows === 1
  },
}

export default image
