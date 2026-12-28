-- ════════════════════════════════════════════════════════════════════════════
-- Índices por `file_id`. La limpieza y el respaldo preguntan, por cada foto, si
-- algo la usa (`UNLINKED` en worker/lib/files.ts). Sin índice cada pregunta
-- recorría la tabla entera: con 600 fotos, unos 180 000 renglones leídos por
-- corrida, y el plan gratuito de D1 permite 5 millones al día. No cambia datos.
-- ════════════════════════════════════════════════════════════════════════════
CREATE INDEX IF NOT EXISTS idx_item_photos_file   ON item_photos (file_id);
CREATE INDEX IF NOT EXISTS idx_payment_files_file ON payment_files (file_id);
CREATE INDEX IF NOT EXISTS idx_expenses_file      ON expenses (file_id);
