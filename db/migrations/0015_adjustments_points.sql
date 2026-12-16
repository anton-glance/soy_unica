-- ════════════════════════════════════════════════════════════════════════════
-- Tres cosas nuevas en la ficha de la clienta:
--
--   1. Ajustes al valor del contrato (+/−) con su motivo obligatorio.
--   2. Puntos: 1 punto = $1 MXN. Se suman y se restan a mano, siempre con un
--      comentario, y se pueden usar para pagar.
--   3. `payments.method` admite 'points': un abono pagado con puntos.
--
-- Los comentarios libres del contrato usan `contracts.notes`, que ya existía y
-- nadie escribía.
-- ════════════════════════════════════════════════════════════════════════════

-- ───────────────────────────────────────────── ajustes al contrato ─────────
-- Sólo se agregan, nunca se editan: cada cambio de valor queda con quién, cuándo
-- y por qué. `contracts.total_cents` ya trae aplicado el ajuste; esta tabla es
-- la historia que lo explica.
CREATE TABLE contract_adjustments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  store_id    TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  delta_cents INTEGER NOT NULL CHECK (delta_cents <> 0),
  reason      TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  total_before_cents INTEGER NOT NULL,
  total_after_cents  INTEGER NOT NULL CHECK (total_after_cents >= 0),
  created_by  INTEGER NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_contract_adjustments ON contract_adjustments (contract_id, created_at);

-- ──────────────────────────────────── pagos: método «puntos» ───────────────
-- SQLite no cambia un CHECK en su lugar: se reconstruye `payments`.
--
-- `payment_files` apunta a `payments(id)` con ON DELETE CASCADE, y
-- `PRAGMA foreign_keys = OFF` no hace nada dentro de la transacción en la que
-- corren las migraciones (lo mismo que explica 0011). Así que, igual que ahí:
-- `defer_foreign_keys` deja la revisión para el COMMIT, y los renglones de
-- `payment_files` se copian aparte antes del DROP y se devuelven después.
--
-- (0007 reconstruyó esta tabla sin ese cuidado y sin volver a crear
-- `idx_payments_store`; aquí se recrea.)
PRAGMA defer_foreign_keys = ON;

DROP TABLE IF EXISTS payment_files_bak;
CREATE TABLE payment_files_bak AS SELECT * FROM payment_files;

CREATE TABLE payments_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id    INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  store_id       TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  paid_at        TEXT CHECK (paid_at IS NULL OR paid_at LIKE '____-__-__'),
  paid_at_raw    TEXT,
  amount_cents   INTEGER NOT NULL CHECK (amount_cents > 0),
  method         TEXT NOT NULL CHECK (method IN ('cash','transfer','points')),
  receipt_folio  TEXT,
  collected_by   INTEGER NOT NULL REFERENCES users(id),
  installment_id INTEGER REFERENCES installments(id),
  voided_at      TEXT,
  voided_by      INTEGER REFERENCES users(id),
  void_reason    TEXT,
  imported       INTEGER NOT NULL DEFAULT 0 CHECK (imported IN (0,1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  CHECK (voided_at IS NULL OR (voided_by IS NOT NULL AND void_reason IS NOT NULL AND length(trim(void_reason)) > 0)),
  CHECK (paid_at IS NOT NULL OR imported = 1)
);

INSERT INTO payments_new (id, contract_id, store_id, paid_at, paid_at_raw, amount_cents, method, receipt_folio,
                          collected_by, installment_id, voided_at, voided_by, void_reason, imported, created_at)
  SELECT id, contract_id, store_id, paid_at, paid_at_raw, amount_cents, method, receipt_folio,
         collected_by, installment_id, voided_at, voided_by, void_reason, imported, created_at
    FROM payments;

DROP TABLE payments;
ALTER TABLE payments_new RENAME TO payments;

CREATE INDEX idx_payments_contract ON payments (contract_id, paid_at);
CREATE INDEX idx_payments_store    ON payments (store_id, paid_at);

INSERT OR IGNORE INTO payment_files (payment_id, file_id) SELECT payment_id, file_id FROM payment_files_bak;
DROP TABLE payment_files_bak;

-- ──────────────────────────────────────────────────────────── puntos ───────
-- Un renglón por movimiento. El saldo de la clienta es la suma de `points`.
-- Positivo = se le sumaron; negativo = se le restaron o los usó para pagar.
-- Cuando se usan para pagar, `payment_id` dice en qué abono; si ese abono se
-- cancela, se agrega un renglón que los devuelve (nunca se borra nada).
CREATE TABLE customer_points (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id    TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  points      INTEGER NOT NULL CHECK (points <> 0),
  kind        TEXT NOT NULL CHECK (kind IN ('manual','payment','payment_void')),
  reason      TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  payment_id  INTEGER REFERENCES payments(id),
  contract_id INTEGER REFERENCES contracts(id),
  created_by  INTEGER NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_customer_points ON customer_points (customer_id, created_at);
CREATE INDEX idx_customer_points_store ON customer_points (store_id, created_at);
