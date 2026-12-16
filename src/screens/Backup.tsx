import { useCallback, useEffect, useRef, useState } from 'react'
import { get, post } from '../lib/api'
import { dateTimeMX } from '../lib/format'
import { ExportError, cachedPhotoCount, clearPhotoCache, downloadAll, saveBlob, uploadSheetsToDrive, type Progress } from '../lib/exportJob'

/**
 * «Respaldo y exportación», en Ajustes, después de Almacenamiento:
 *
 *   · Descargar todo — la base completa de las dos sucursales en un ZIP: los
 *     Excel por módulo, todas las fotos ordenadas y un LEEME. Se reanuda sola
 *     si se corta.
 *   · Google Drive — el respaldo semanal. Se conecta una vez y corre solo.
 */

export interface DriveStatus {
  configured: boolean; redirect_uri: string; connected: boolean; email: string | null
  connected_at: string | null; connected_by: string | null
  last_photo_at: string | null; last_sheets_at: string | null; sheets_due: boolean
  photos_pending: number; photos_done: number; last_error: string | null; last_error_at: string | null
}

const mb = (n: number) => `${(n / 1024 / 1024).toLocaleString('es-MX', { maximumFractionDigits: 1 })} MB`

function Bar({ fraction }: { fraction: number }) {
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
      <div className="progress__fill" style={{ width: `${Math.min(100, Math.max(0, fraction * 100))}%` }} />
    </div>
  )
}

export function BackupCard() {
  return (
    <div className="panel" id="respaldo">
      <h3 className="panel__title">Respaldo y exportación</h3>
      <DownloadAll />
      <DriveBackup />
    </div>
  )
}

// ──────────────────────────────────────────────────────── descargar todo ──
function DownloadAll() {
  const [progress, setProgress] = useState<Progress | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [cached, setCached] = useState(0)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => { void cachedPhotoCount().then(setCached) }, [])
  // Si se sale de la pantalla a media descarga, se pausa (lo bajado se queda).
  useEffect(() => () => abort.current?.abort(), [])

  async function start() {
    setError(null); setDone(null); setRunning(true)
    const controller = new AbortController()
    abort.current = controller
    try {
      const { blob, name, missing } = await downloadAll(setProgress, controller.signal)
      saveBlob(blob, name)
      setDone(`Listo: ${name} (${mb(blob.size)}).${missing.length ? ` ${missing.length} fotos ya no estaban guardadas; vienen listadas en «FOTOS QUE FALTAN.txt».` : ''} Si no se guardó, vuelve a tocar «Descargar todo»: ya no baja nada de nuevo.`)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') setError('En pausa. Lo ya descargado se conserva en esta tableta.')
      else setError(err instanceof ExportError || err instanceof Error ? err.message : 'Algo falló. Toca «Continuar».')
    } finally {
      setRunning(false)
      abort.current = null
      setCached(await cachedPhotoCount())
    }
  }

  return (
    <div className="subpanel subpanel--first">
      <h4>Descargar todo</h4>
      <p className="muted">
        Toda la información de las dos sucursales en un solo archivo ZIP: inventario, clientas, ventas, pagos y gastos en
        Excel (todo junto y por mes), y todas las fotos ordenadas en carpetas por vestido, por clienta y por mes. Trae un
        LEEME que explica cada carpeta. Con este archivo se puede seguir trabajando en Excel o pasar todo a otro sistema.
      </p>
      {cached > 0 && !running && !done && (
        <p className="hint">Hay {cached.toLocaleString('es-MX')} fotos ya descargadas en esta tableta de un intento anterior: se continúa desde ahí.</p>
      )}

      {running && progress && (
        <div className="progress-block">
          <Bar fraction={progress.fraction} />
          <p className="progress__label">
            {progress.label}
            {progress.phase === 'photos' && progress.bytesTotal > 1 && <span className="muted"> · {mb(progress.bytesDone)} de {mb(progress.bytesTotal)}</span>}
            <span className="muted"> · {Math.floor(progress.fraction * 100)} %</span>
          </p>
        </div>
      )}
      {error && <p className="state late" role="alert">{error}</p>}
      {done && <p className="state">{done}</p>}

      <div className="row">
        {running ? (
          <button type="button" className="btn-quiet" onClick={() => abort.current?.abort()}>Pausar</button>
        ) : (
          <button type="button" className="btn-main" onClick={() => void start()}>
            {error || (cached > 0 && !done) ? 'Continuar la descarga' : 'Descargar todo'}
          </button>
        )}
        {!running && cached > 0 && (
          <button type="button" className="btn-quiet" onClick={async () => { await clearPhotoCache(); setCached(0); setProgress(null); setDone(null); setError(null) }}>
            Liberar espacio de la tableta
          </button>
        )}
      </div>
      <p className="hint">Si la descarga se corta (señal, pantalla apagada, pestaña cerrada), vuelve a esta pantalla y toca «Continuar»: no empieza de cero.</p>
    </div>
  )
}

// ───────────────────────────────────────────────────────────── Drive ──
/** El respaldo semanal de las hojas: si ya toca, lo corre esta tableta. */
const LOCK_KEY = 'su:drive-sheets-lock'

export async function runSheetsIfDue(status: DriveStatus | null, onProgress?: (label: string, fraction: number) => void, force = false): Promise<boolean> {
  if (!status?.connected || (!status.sheets_due && !force)) return false
  // Una sola tableta a la vez (la marca vence sola a los 20 minutos).
  const lock = Number(localStorage.getItem(LOCK_KEY) ?? 0)
  if (!force && Date.now() - lock < 20 * 60_000) return false
  localStorage.setItem(LOCK_KEY, String(Date.now()))
  try {
    await uploadSheetsToDrive(onProgress ?? (() => undefined))
    return true
  } finally {
    localStorage.removeItem(LOCK_KEY)
  }
}

function DriveBackup() {
  const [status, setStatus] = useState<DriveStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<{ label: string; fraction: number } | null>(null)
  const [notice, setNotice] = useState<string | null>(() => {
    const result = new URLSearchParams(window.location.search).get('drive')
    if (!result) return null
    return result === 'ok' ? 'Google Drive quedó conectado. El respaldo ya corre solo.'
      : result === 'cancelado' ? 'Se canceló la conexión con Google.'
      : `No se pudo conectar: ${result === 'error' ? 'vuelve a intentar.' : result}`
  })
  const stop = useRef(false)

  const load = useCallback(async () => {
    try {
      const { data } = await get<DriveStatus>('/gdrive/status')
      setStatus(data)
      return data
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo leer el estado del respaldo.')
      return null
    }
  }, [])

  useEffect(() => {
    // Quita ?drive=… de la dirección para que un recargar no repita el aviso.
    if (window.location.search.includes('drive=')) window.history.replaceState(null, '', '/ajustes#respaldo')
    void load()
    return () => { stop.current = true }
  }, [load])

  async function backupNow() {
    setError(null); stop.current = false
    try {
      setBusy({ label: 'Subiendo las hojas de Excel…', fraction: 0 })
      await runSheetsIfDue(status, (label, f) => setBusy({ label, fraction: 0.3 * f }), true)
      // Luego las fotos que falten, en tandas, mientras la pantalla esté abierta.
      let current = await load()
      const start = current?.photos_pending ?? 0
      while (!stop.current && current && current.photos_pending > 0) {
        const r = await post<{ uploaded: number; pending: number; error: string | null }>('/gdrive/run')
        if (r.error) throw new Error(r.error)
        setBusy({ label: `Subiendo fotos: faltan ${r.pending.toLocaleString('es-MX')}`, fraction: 0.3 + 0.7 * (start ? 1 - r.pending / start : 1) })
        current = { ...current, photos_pending: r.pending }
        if (r.uploaded === 0) break
      }
      setNotice('Respaldo al día.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo respaldar.')
    } finally {
      setBusy(null)
      await load()
    }
  }

  if (!status) return error ? <p className="err">{error}</p> : null

  return (
    <div className="subpanel">
      <h4>Respaldo semanal en Google Drive</h4>
      {notice && <p className="state">{notice}</p>}

      {!status.configured && (
        <p className="muted">
          Falta configurar la conexión con Google en el servidor (lo hace quien instaló el sistema; ver docs/BACKUP.md).
          Mientras tanto, «Descargar todo» funciona igual.
          <br />Dirección de regreso para Google: <code className="mono">{status.redirect_uri}</code>
        </p>
      )}

      {status.configured && !status.connected && (
        <>
          <p className="muted">
            Cada semana se guarda en Google Drive una copia igual a «Descargar todo», en la carpeta «Soy Única - respaldo».
            Se conecta una sola vez, desde cualquier tableta, y ya funciona en todas.
          </p>
          {status.email && <p className="hint">Antes estaba conectado a {status.email}.</p>}
          <a className="btn-main" href="/api/gdrive/connect">Conectar Google Drive</a>
        </>
      )}

      {status.connected && (
        <>
          <p>Conectado a <b>{status.email ?? 'Google Drive'}</b>{status.connected_at && <span className="muted"> · desde {dateTimeMX(status.connected_at)}{status.connected_by ? ` · por ${status.connected_by}` : ''}</span>}</p>
          <ul className="facts">
            <li>Hojas de Excel: {status.last_sheets_at ? `última copia ${dateTimeMX(status.last_sheets_at)}` : 'todavía no se han copiado'}{status.sheets_due ? ' · toca esta semana' : ''}</li>
            <li>Fotos: {status.photos_done.toLocaleString('es-MX')} respaldadas{status.photos_pending > 0 ? ` · ${status.photos_pending.toLocaleString('es-MX')} en fila (se suben solas cada 10 minutos)` : ' · al día'}</li>
          </ul>
          {status.last_error && <p className="state late">Último problema ({dateTimeMX(status.last_error_at)}): {status.last_error}</p>}
          {busy && (
            <div className="progress-block">
              <Bar fraction={busy.fraction} />
              <p className="progress__label">{busy.label}</p>
            </div>
          )}
          {error && <p className="err" role="alert">{error}</p>}
          <div className="row">
            {busy
              ? <button type="button" className="btn-quiet" onClick={() => { stop.current = true }}>Detener</button>
              : <button type="button" className="btn-main" onClick={() => void backupNow()}>Respaldar ahora</button>}
            <button
              type="button" className="btn-link btn-link--small" disabled={Boolean(busy)}
              onClick={async () => {
                if (!window.confirm('¿Desconectar Google Drive? Lo que ya está en Drive se queda ahí; el respaldo deja de correr hasta que se vuelva a conectar.')) return
                await post('/gdrive/disconnect')
                setNotice('Google Drive quedó desconectado.')
                await load()
              }}
            >
              Desconectar
            </button>
          </div>
          <p className="hint">
            Las hojas se copian cada semana la primera vez que la dueña abre el sistema; las fotos se suben solas, sin que
            ninguna tableta tenga que estar prendida.
          </p>
        </>
      )}
    </div>
  )
}
