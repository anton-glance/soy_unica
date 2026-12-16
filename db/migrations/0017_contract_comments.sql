-- ════════════════════════════════════════════════════════════════════════════
-- Comentarios del contrato como renglones: se escribe, se guarda, y queda en el
-- historial de la ficha (sólo lectura), junto con lo demás que le pasó al
-- contrato: pagos, ajustes, accesorios, documentos.
--
-- Reemplaza el cuadro único de `contracts.notes`. Lo que ya estuviera escrito
-- ahí pasa como el primer comentario, con la fecha de su última modificación.
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE contract_comments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  store_id    TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  body        TEXT NOT NULL CHECK (length(trim(body)) > 0),
  created_by  INTEGER NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_contract_comments ON contract_comments (contract_id, created_at);

INSERT INTO contract_comments (contract_id, store_id, body, created_by, created_at)
  SELECT id, store_id, notes, seller_id, updated_at
    FROM contracts
   WHERE notes IS NOT NULL AND length(trim(notes)) > 0;
