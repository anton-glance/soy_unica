-- ════════════════════════════════════════════════════════════════════════════
-- La ficha de la clienta deja de ser una estructura fija.
-- ════════════════════════════════════════════════════════════════════════════

-- ── Estados puestos a mano ──────────────────────────────────────────────────
-- Son sólo una etiqueta: no mueven dinero, existencias, contratos ni reportes.
-- Hasta 10 por sucursal (lo cuida la API).
CREATE TABLE client_statuses (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id   TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_client_statuses ON client_statuses (store_id, sort);

INSERT INTO client_statuses (store_id, name, sort)
  SELECT s.id, v.name, v.sort FROM stores s
  JOIN (SELECT 'Contrato cancelado' AS name, 1 AS sort
        UNION ALL SELECT 'Existente en tienda', 2
        UNION ALL SELECT 'En producción', 3
        UNION ALL SELECT 'Pendiente medidas', 4) v
  ORDER BY s.id, v.sort;

ALTER TABLE customers ADD COLUMN status_id INTEGER REFERENCES client_statuses(id) ON DELETE SET NULL;

-- ── Renglones del contrato: envío, ajustes del vestido y lo que haga falta ──
-- Nada apunta a `contract_items`, así que se reconstruye sin más.
CREATE TABLE contract_items_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  item_id     INTEGER REFERENCES items(id),
  description TEXT NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 0,
  line_kind   TEXT NOT NULL CHECK (line_kind IN (
                'dress','accessory','surcharge','gift_credit','shipping','alteration','other')),
  sort        INTEGER NOT NULL DEFAULT 0,
  added_at    TEXT,
  -- Qué hay que ajustarle al vestido, o cualquier detalle del renglón.
  note        TEXT
);
INSERT INTO contract_items_new (id, contract_id, item_id, description, price_cents, line_kind, sort, added_at)
  SELECT id, contract_id, item_id, description, price_cents, line_kind, sort, added_at FROM contract_items;
DROP TABLE contract_items;
ALTER TABLE contract_items_new RENAME TO contract_items;
CREATE INDEX idx_contract_items ON contract_items (contract_id, sort);

-- Las fotos de un ajuste del vestido.
CREATE TABLE contract_item_files (
  contract_item_id INTEGER NOT NULL REFERENCES contract_items(id) ON DELETE CASCADE,
  file_id          TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (contract_item_id, file_id)
);
CREATE INDEX idx_contract_item_files ON contract_item_files (file_id);

-- El nombre que se le puso a mano a un documento. Con nombre propio ya no es
-- la hoja de «Ajustes de medidas», aunque comparta su `kind`.
ALTER TABLE files ADD COLUMN label TEXT;

-- ── Plan de pago por clienta ────────────────────────────────────────────────
-- Con qué porcentaje se pactó el pago; NULL = se pactó en pesos. Si el total
-- cambia, los que van en porcentaje se recalculan.
ALTER TABLE installments ADD COLUMN pct REAL CHECK (pct IS NULL OR (pct > 0 AND pct <= 100));

-- El total con el que se firmó. Antes se deducía restando lo que cambió
-- después; con renglones que se editan ya no se puede deducir.
ALTER TABLE contracts ADD COLUMN signed_total_cents INTEGER;
UPDATE contracts SET signed_total_cents = total_cents
  - (SELECT IFNULL(SUM(delta_cents), 0) FROM contract_adjustments a WHERE a.contract_id = contracts.id)
  - (SELECT IFNULL(SUM(price_cents), 0) FROM contract_items l WHERE l.contract_id = contracts.id AND l.added_at IS NOT NULL)
  + (SELECT IFNULL(SUM(json_extract(after, '$.price_cents')), 0) FROM audit_log
      WHERE entity = 'contract' AND entity_id = CAST(contracts.id AS TEXT) AND action = 'accessory_removed'
        AND IFNULL(json_extract(after, '$.added_later'), 0) = 0)
WHERE status <> 'draft';

-- El contrato impreso nombraba tres planes fijos que ya no existen. En su lugar
-- va el plan de cada clienta. Sólo se cambia si la frase sigue como se sembró:
-- un texto que la dueña ya editó no se toca (Ajustes avisa si falta el marcador).
UPDATE stores SET contract_template = replace(contract_template,
  'a)50% (apartado) y 50% (cuando vestido esta listo). B) 40% ( apartado)-30% - 30% (cada mes) C)20% 5 meses.   el vestido',
  'Plan de pago pactado: {{plan_summary}}.   el vestido');
