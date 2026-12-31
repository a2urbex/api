interface MysqlOpts {
  host: string
  user: string
  password: string
  database: string
  port: number
  connectionLimit: number
}
type db = import('@core/Db').default

type Bindings = {}
type Variables = {
  user: User
  id: number
}

interface User {
  id: number
  email: string
  roles: string[]
  // version de session et échéance du jeton (lues dans le JWT par le middleware)
  tv?: number
  exp?: number
}

interface SearchFilters {
  string?: string
  categories?: number[]
  countries?: number[]
  sources?: number[]
  excludedSources?: string[]
  users?: number[]
  page?: number
  favoriteId?: number
  showInvalid?: boolean
  // statuts personnels visibles : 'all' (admin), [soi, amis] sinon ; absent = statut global seulement
  statusScope?: number[] | 'all'
  bbox?: [number, number, number, number]
  // plusieurs cadres (sections d'un trajet) : un point dans l'un d'eux suffit
  boxes?: [number, number, number, number][]
  ids?: number[]
  statuses?: string[]
  ratings?: string[]
  dateFrom?: string
  dateTo?: string
}

type Zone =
  | { type: 'circle'; lat: number; lon: number; radius: number }
  | { type: 'polygon'; points: [number, number][] }

interface Location {
  id: string
  lat: number
  lon: number
  name: string
  image: string
  categoryName: string
  categoryIcon: string
  categoryColor: string
  fids: string[]
}

interface LocationFilters {
  categories: { [key: string]: string }
  countries: { [key: string]: string }
  sources?: { [key: string]: string }
}

interface Friend {
  id: string
  username: string
  image: string
}

interface Favorite {
  id: string
  name: string
  share: boolean
  disabled: boolean
  count: number
  users?: string[]
}

declare module 'bun' {
  class Image {
    constructor(input: ArrayBufferView | ArrayBuffer | Blob, opts?: { maxPixels?: number; autoOrient?: boolean })
    metadata(): Promise<{ width: number; height: number; format: string }>
    resize(width: number, height?: number, opts?: { fit?: 'fill' | 'inside'; withoutEnlargement?: boolean }): Image
    webp(opts?: { quality?: number; lossless?: boolean }): Image
    bytes(): Promise<Uint8Array>
  }
}
