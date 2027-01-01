-- OpenBDPM V1.1 - Durcissement des coûts de lectures D1, index ciblés et coupe-circuit

-- 1. Masque 4 bits sur medicament_fiches pour éviter les sous-requêtes EXISTS sur presentations
-- bit 1 (1) : non remboursée & non commercialisée
-- bit 2 (2) : non remboursée & commercialisée
-- bit 4 (4) : remboursée & non commercialisée
-- bit 8 (8) : remboursée & commercialisée
ALTER TABLE medicament_fiches ADD COLUMN pres_flags INTEGER NOT NULL DEFAULT 0;

UPDATE medicament_fiches
SET pres_flags = COALESCE((
  SELECT
    (MAX(CASE WHEN p.remboursee = 0 AND p.commercialisee = 0 THEN 1 ELSE 0 END) * 1) |
    (MAX(CASE WHEN p.remboursee = 0 AND p.commercialisee = 1 THEN 1 ELSE 0 END) * 2) |
    (MAX(CASE WHEN p.remboursee = 1 AND p.commercialisee = 0 THEN 1 ELSE 0 END) * 4) |
    (MAX(CASE WHEN p.remboursee = 1 AND p.commercialisee = 1 THEN 1 ELSE 0 END) * 8)
  FROM presentations p
  WHERE p.cis = medicament_fiches.cis AND p.valid_to_rev IS NULL
), 0)
WHERE valid_to_rev IS NULL;

-- 2. Index ciblés pour éliminer les full-table scans
CREATE INDEX IF NOT EXISTS idx_fiches_forme ON medicament_fiches (forme_norm, denomination_norm, cis);
CREATE INDEX IF NOT EXISTS idx_fiches_rupture ON medicament_fiches (denomination_norm, cis) WHERE has_rupture = 1;
CREATE INDEX IF NOT EXISTS idx_fiches_mitm ON medicament_fiches (denomination_norm, cis) WHERE is_mitm = 1;
CREATE INDEX IF NOT EXISTS idx_fiches_generique ON medicament_fiches (denomination_norm, cis) WHERE has_generique = 1;
CREATE INDEX IF NOT EXISTS idx_avis_order ON avis_has (last_date_avis DESC, cis ASC, code_dossier_has ASC);
CREATE INDEX IF NOT EXISTS idx_mitm_atc ON mitm (code_atc COLLATE NOCASE, cis);
CREATE INDEX IF NOT EXISTS idx_infos_date ON infos_importantes (date_debut DESC, cis ASC, row_key ASC);
CREATE INDEX IF NOT EXISTS idx_infos_fin ON infos_importantes (date_fin, date_debut);
CREATE INDEX IF NOT EXISTS idx_changes_date ON changes (date_detection, id);

-- 3. Index MVCC des niveaux SMR / ASMR (clé primaire couvrante, zéro index secondaire)
CREATE TABLE IF NOT EXISTS avis_has_levels (
  kind TEXT NOT NULL, -- 'smr' | 'asmr'
  level_norm TEXT NOT NULL,
  last_date_avis TEXT NOT NULL DEFAULT '',
  cis TEXT NOT NULL,
  code_dossier_has TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (kind, level_norm, last_date_avis, cis, code_dossier_has, valid_from_rev)
);

-- 4. Coupe-circuit automatique (service_guard)
CREATE TABLE IF NOT EXISTS service_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'normal', -- 'normal' | 'degraded_readonly'
  reason TEXT,
  d1_rows_read_24h INTEGER,
  d1_rows_read_month INTEGER,
  checked_at TEXT,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO service_guard (id, mode, updated_at)
VALUES (1, 'normal', '1970-01-01T00:00:00.000Z');
