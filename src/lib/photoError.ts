import { ApiError, OfflineError } from './api'
import { ImageError } from './image'

/** Qué decirle a quien subió una foto que no entró. */
export function photoError(err: unknown): string {
  return err instanceof ImageError || err instanceof ApiError || err instanceof OfflineError
    ? err.message
    : 'No se pudo subir la foto. Vuelve a intentar.'
}
