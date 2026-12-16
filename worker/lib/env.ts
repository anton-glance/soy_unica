export interface Env {
  DB: D1Database
  R2: R2Bucket
  ASSETS?: Fetcher
  JWT_SECRET: string
  /** Respaldo en Google Drive (docs/BACKUP.md). Sin ellos, el respaldo se ofrece apagado. */
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  /** Sólo en pruebas: un Drive falso local en lugar de Google. */
  GOOGLE_API_BASE?: string
  GOOGLE_OAUTH_BASE?: string
  GOOGLE_ACCOUNTS_BASE?: string
  /** Dirección pública de la app, si el Worker no la ve tal cual (desarrollo local detrás de Vite). */
  PUBLIC_URL?: string
}

export type StoreId = 'mty' | 'cdmx'
export type Role = 'owner' | 'seller'

export interface Session {
  userId: number
  store: StoreId
  role: Role
  name: string
}

/** Variables que Hono lleva en el contexto. */
export interface Vars {
  session: Session
}

export type AppEnv = { Bindings: Env; Variables: Vars }
