-- ════════════════════════════════════════════════════════════════════════════
-- Respaldo en Drive por semanas: «Soy Única - respaldo/AAAA-MM-DD/…», una
-- carpeta por semana (el lunes) con todo adentro. `current_week` es la semana
-- vigente: ahí van las fotos (que se mudan a la semana nueva cuando cambia) y
-- las hojas. NULL = todavía no hay semana (o el respaldo era del formato
-- anterior, con las carpetas sueltas en la raíz; se acomoda solo).
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE gdrive_auth ADD COLUMN current_week TEXT;
