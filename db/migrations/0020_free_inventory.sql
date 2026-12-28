-- ════════════════════════════════════════════════════════════════════════════
-- El inventario deja de mandar sobre la venta.
--
--   · La cantidad la escribe la tienda. Lo único automático es −1 al vender, y
--     puede quedar en negativo: se quita el CHECK (quantity >= 0). Que nadie
--     GUARDE un negativo a mano lo cuida la API, no la tabla.
--   · Un vestido único ya no se «reserva» ni se «vende»: se puede volver a
--     vender. Costura, aviso y entrega son de cada contrato, no del artículo
--     (el mismo vestido puede ir en dos), así que esas fechas se mudan allá.
--
-- `items.contract_id` y sus fechas de costura se quedan como estaban, de
-- historial: ya nadie las lee ni las escribe.
--
-- SQLite no cambia un CHECK en su lugar: `items` se reconstruye igual que en
-- 0011 (ahí está explicado por qué se copian aparte las tres tablas hijas).
-- ════════════════════════════════════════════════════════════════════════════

ALTER TABLE contracts ADD COLUMN tailoring_started_at TEXT;
ALTER TABLE contracts ADD COLUMN tailoring_done_at    TEXT;
ALTER TABLE contracts ADD COLUMN ready_notified_at    TEXT;
ALTER TABLE contracts ADD COLUMN delivered_at         TEXT;

UPDATE contracts SET
  tailoring_started_at = (SELECT MAX(i.tailoring_started_at) FROM items i WHERE i.contract_id = contracts.id),
  tailoring_done_at    = (SELECT MAX(i.tailoring_done_at)    FROM items i WHERE i.contract_id = contracts.id),
  ready_notified_at    = (SELECT MAX(i.ready_notified_at)    FROM items i WHERE i.contract_id = contracts.id),
  delivered_at         = (SELECT MAX(i.delivered_at)         FROM items i WHERE i.contract_id = contracts.id)
WHERE EXISTS (SELECT 1 FROM items i WHERE i.contract_id = contracts.id);

PRAGMA defer_foreign_keys = ON;

-- Los de `item_photos` viven en esa tabla y escriben en `items`: si siguieran
-- puestos, borrar en cascada las fotos a media reconstrucción fallaría.
DROP TRIGGER IF EXISTS items_modified_on_photo_insert;
DROP TRIGGER IF EXISTS items_modified_on_photo_update;
DROP TRIGGER IF EXISTS items_modified_on_photo_delete;
DROP TRIGGER IF EXISTS items_modified_on_insert;
DROP TRIGGER IF EXISTS items_modified_on_update;

DROP TABLE IF EXISTS items_bak;
DROP TABLE IF EXISTS item_photos_bak;
DROP TABLE IF EXISTS session_favorites_bak;
DROP TABLE IF EXISTS session_selections_bak;

CREATE TABLE items_bak AS SELECT * FROM items;
CREATE TABLE item_photos_bak AS SELECT * FROM item_photos;
CREATE TABLE session_favorites_bak AS SELECT * FROM session_favorites;
CREATE TABLE session_selections_bak AS SELECT * FROM session_selections;

DROP TABLE items;

CREATE TABLE items (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id             TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  code                 TEXT NOT NULL,
  kind                 TEXT NOT NULL CHECK (kind IN ('dress','mantilla','tiara','cinto','otros')),
  acquisition          TEXT NOT NULL CHECK (acquisition IN ('unidad','pedido')),
  condition            TEXT NOT NULL CHECK (condition IN ('nuevo','muestra','exhibicion','liquidacion')),
  name                 TEXT NOT NULL,
  brand                TEXT,
  size                 TEXT,
  cut                  TEXT,
  color                TEXT,
  cost_cents           INTEGER NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
  price_cents          INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  -- Cuántos hay, escrito a mano. Negativo = se vendió más de lo que había.
  quantity             INTEGER,
  status               TEXT NOT NULL DEFAULT 'available' CHECK (status IN (
                         'available','watching','reserved','tailoring',
                         'tailored','ready','sold','retired')),
  location             TEXT,
  notes                TEXT,
  intake_date          TEXT,
  held_by_session      INTEGER REFERENCES kiosk_sessions(id),
  contract_id          INTEGER REFERENCES contracts(id),
  tailoring_started_at TEXT,
  tailoring_done_at    TEXT,
  ready_notified_at    TEXT,
  delivered_at         TEXT,
  needs_review         INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0,1)),
  review_fields        TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  modified_at          TEXT,
  deleted_at           TEXT,
  deleted_by           INTEGER REFERENCES users(id),
  UNIQUE (store_id, code),
  CHECK (acquisition <> 'pedido' OR (held_by_session IS NULL AND status = 'available'))
);

INSERT INTO items (
  id, store_id, code, kind, acquisition, condition, name, brand, size, cut, color,
  cost_cents, price_cents, quantity, status, location, notes, intake_date,
  held_by_session, contract_id, tailoring_started_at, tailoring_done_at,
  ready_notified_at, delivered_at, needs_review, review_fields, created_at, updated_at,
  modified_at, deleted_at, deleted_by
)
SELECT
  id, store_id, code, kind, acquisition, condition, name, brand, size, cut, color,
  cost_cents, price_cents, quantity,
  -- Lo apartado por una venta o ya vendido vuelve a verse en el catálogo. La
  -- cantidad no se toca: si hay que corregirla, es a mano.
  CASE WHEN status IN ('reserved','tailoring','tailored','ready','sold') THEN 'available' ELSE status END,
  location, notes, intake_date, held_by_session, contract_id, tailoring_started_at,
  tailoring_done_at, ready_notified_at, delivered_at, needs_review, review_fields,
  created_at, updated_at, modified_at, deleted_at, deleted_by
FROM items_bak;

INSERT OR IGNORE INTO item_photos (id, item_id, file_id, sort, is_primary)
  SELECT id, item_id, file_id, sort, is_primary FROM item_photos_bak;
INSERT OR IGNORE INTO session_favorites (session_id, item_id, added_at)
  SELECT session_id, item_id, added_at FROM session_favorites_bak;
INSERT OR IGNORE INTO session_selections (session_id, item_id, line_kind, at)
  SELECT session_id, item_id, line_kind, at FROM session_selections_bak;

DROP TABLE items_bak;
DROP TABLE item_photos_bak;
DROP TABLE session_favorites_bak;
DROP TABLE session_selections_bak;

CREATE INDEX idx_items_store_status ON items (store_id, status);
CREATE INDEX idx_items_hold         ON items (held_by_session);
CREATE INDEX idx_items_contract     ON items (contract_id);
CREATE INDEX idx_items_code         ON items (store_id, code);
CREATE INDEX idx_items_needs_review ON items (store_id, needs_review);

CREATE TRIGGER items_modified_on_insert AFTER INSERT ON items
BEGIN
  UPDATE items SET modified_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
   WHERE id = NEW.id AND modified_at IS NULL;
END;

-- …y cualquier cambio a sus datos lo mueve, también los que hace una venta
-- (cantidad, estado, contrato, costura, entrega). Se escucha por columna, así
-- que lo derivado (`needs_review`, `review_fields`) y el apartado temporal
-- (`held_by_session`) no cuentan; y pasar de «disponible» a «viendo ahora» y
-- de regreso tampoco, que es sólo alguien mirando el artículo.
CREATE TRIGGER items_modified_on_update
AFTER UPDATE OF code, kind, acquisition, condition, name, brand, size, cut, color,
                cost_cents, price_cents, quantity, status, location, notes, intake_date,
                contract_id, tailoring_started_at, tailoring_done_at, ready_notified_at,
                delivered_at ON items
WHEN NOT (OLD.status = 'available' AND NEW.status = 'watching')
 AND NOT (OLD.status = 'watching' AND NEW.status = 'available')
BEGIN
  UPDATE items SET modified_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = NEW.id;
END;

-- Cambiar las fotos también es cambiar el artículo.
CREATE TRIGGER items_modified_on_photo_insert AFTER INSERT ON item_photos
BEGIN
  UPDATE items SET modified_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = NEW.item_id;
END;
CREATE TRIGGER items_modified_on_photo_update AFTER UPDATE ON item_photos
BEGIN
  UPDATE items SET modified_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = NEW.item_id;
END;
CREATE TRIGGER items_modified_on_photo_delete AFTER DELETE ON item_photos
BEGIN
  UPDATE items SET modified_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = OLD.item_id;
END;
