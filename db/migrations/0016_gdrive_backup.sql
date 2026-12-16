-- ════════════════════════════════════════════════════════════════════════════
-- Respaldo semanal en Google Drive.
--
-- Una sola conexión para todo el negocio (las dos sucursales van al mismo
-- respaldo). Se conecta una vez, desde cualquier tableta, y sirve en todas:
-- el permiso de Google vive aquí, en el servidor, no en el navegador.
--
-- `refresh_token_enc` va cifrado (AES-GCM con una llave derivada de
-- JWT_SECRET). NULL = desconectado; el renglón se queda para recordar con qué
-- cuenta se respaldó la última vez.
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE gdrive_auth (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  email             TEXT,
  refresh_token_enc TEXT,
  access_token      TEXT,
  access_expires_at INTEGER,
  connected_at      TEXT,
  connected_by      INTEGER REFERENCES users(id),
  last_photo_at     TEXT,
  last_sheets_at    TEXT,
  last_error        TEXT,
  last_error_at     TEXT
);

-- Las carpetas y hojas que ya existen en Drive, por su ruta dentro del
-- respaldo: así no se busca ni se crea dos veces la misma carpeta.
CREATE TABLE gdrive_items (
  path       TEXT PRIMARY KEY,
  drive_id   TEXT NOT NULL,
  is_folder  INTEGER NOT NULL CHECK (is_folder IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Las fotos que faltan por subir son las que tienen `archived_at` nulo.
CREATE INDEX idx_files_archived ON files (archived_at);
