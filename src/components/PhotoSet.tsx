import { useId, useState } from 'react'
import { IMAGE_ACCEPT, prepareImage, type PhotoKind } from '../lib/image'
import { photoError } from '../lib/photoError'
import { upload } from '../lib/api'

export interface Shot { file_id: string; url: string }

/**
 * Las fotos del artículo, una marcada como principal. Sin tope: una prenda
 * puede necesitar más de cinco ángulos y antes se rechazaba la sexta sin
 * ninguna razón de negocio detrás, sólo un número puesto por poner uno. Usa el
 * mismo redimensionado en la tableta que el resto: la foto se comprime antes
 * de subirse, nunca viaja el original de la cámara.
 */
export function PhotoSet({ photos, primary, onChange, max = Infinity, kind = 'item_photo', plain }: {
  photos: Shot[]
  primary: string | null
  kind?: PhotoKind
  /** Fotos que no llevan principal (las de un ajuste del vestido). */
  plain?: boolean
  onChange: (photos: Shot[], primary: string | null) => void
  max?: number
}) {
  const id = useId()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const full = photos.length >= max

  async function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0) return
    setError(null)
    const batch = files.slice(0, max - photos.length)
    const added: Shot[] = []
    const failed: string[] = []
    // De una en una, para no llenar la memoria de la tableta. Si una falla, las
    // demás sí entran y se dice cuál faltó.
    for (const [i, file] of batch.entries()) {
      setBusy(batch.length > 1 ? `Subiendo ${i + 1} de ${batch.length}…` : 'Subiendo…')
      try {
        const prepared = await prepareImage(file, kind)
        const { id: fileId } = await upload(prepared.blob, kind, { width: prepared.width, height: prepared.height })
        added.push({ file_id: fileId, url: URL.createObjectURL(prepared.blob) })
      } catch (err) {
        failed.push(batch.length > 1 ? `${file.name}: ${photoError(err)}` : photoError(err))
      }
    }
    setBusy(null)
    if (failed.length > 0) setError(failed.join(' '))
    if (added.length > 0) {
      const next = [...photos, ...added]
      onChange(next, primary ?? next[0]?.file_id ?? null)
    }
  }

  function remove(fileId: string) {
    const next = photos.filter((p) => p.file_id !== fileId)
    onChange(next, primary === fileId ? (next[0]?.file_id ?? null) : primary)
  }

  return (
    <>
      <div className="shots">
        {photos.map((p) => (
          <figure key={p.file_id} className={`shots__one${!plain && primary === p.file_id ? ' is-primary' : ''}`}>
            <img src={p.url} alt="" />
            <figcaption>
              {!plain && (
                <button
                  type="button"
                  className="chip chip--sm"
                  aria-pressed={primary === p.file_id}
                  onClick={() => onChange(photos, p.file_id)}
                >
                  {primary === p.file_id ? 'Principal' : 'Hacer principal'}
                </button>
              )}
              <button type="button" className="btn-quiet" onClick={() => remove(p.file_id)}>Quitar</button>
            </figcaption>
          </figure>
        ))}

        {!full && (
          <>
            <label htmlFor={id} className="shots__add">
              {busy && <span className="spinner" aria-hidden="true" />}
              <span>{busy ?? 'Agregar foto'}</span>
              <em>{Number.isFinite(max) ? `${photos.length} de ${max}` : `${photos.length} ${photos.length === 1 ? 'foto' : 'fotos'}`}</em>
            </label>
            <input
              id={id}
              type="file"
              accept={IMAGE_ACCEPT}
              disabled={busy !== null}
              multiple
              onChange={onPick}
              style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
            />
          </>
        )}
      </div>
      {error && <p className="err" role="alert">{error}</p>}
    </>
  )
}
