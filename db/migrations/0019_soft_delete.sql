-- ════════════════════════════════════════════════════════════════════════════
-- Borrar sin borrar. La dueña puede quitar un renglón de Clientes, Inventario,
-- Gastos o Pagos: deja de verse y de contar en cualquier cálculo, pero el dato
-- se queda en la base (y en «Datos originales» del respaldo) con quién y
-- cuándo lo quitó.
--
-- Un pago quitado además queda cancelado (voided_at), que es lo que ya excluye
-- todos los cálculos de dinero. Quitar a una clienta quita también sus
-- contratos y sus pagos.
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE customers ADD COLUMN deleted_at TEXT;
ALTER TABLE customers ADD COLUMN deleted_by INTEGER REFERENCES users(id);
ALTER TABLE contracts ADD COLUMN deleted_at TEXT;
ALTER TABLE contracts ADD COLUMN deleted_by INTEGER REFERENCES users(id);
ALTER TABLE items     ADD COLUMN deleted_at TEXT;
ALTER TABLE items     ADD COLUMN deleted_by INTEGER REFERENCES users(id);
ALTER TABLE expenses  ADD COLUMN deleted_at TEXT;
ALTER TABLE expenses  ADD COLUMN deleted_by INTEGER REFERENCES users(id);
ALTER TABLE payments  ADD COLUMN deleted_at TEXT;
ALTER TABLE payments  ADD COLUMN deleted_by INTEGER REFERENCES users(id);
