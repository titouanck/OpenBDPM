-- OpenBDPM V1 - Schéma D1 (MVCC par révision + fiches regroupées par CIS + index ciblés)
-- Conçu pour minimiser le nombre d'écritures facturées sur D1 Free (100 000 écritures/jour, index compris).

CREATE TABLE IF NOT EXISTS active_pointer (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active_rev INTEGER,
  previous_rev INTEGER,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO active_pointer (id, active_rev, previous_rev, updated_at)
VALUES (1, NULL, NULL, '1970-01-01T00:00:00.000Z');

CREATE TABLE IF NOT EXISTS releases (
  rev INTEGER PRIMARY KEY,
  status TEXT NOT NULL, -- 'staging' | 'published' | 'superseded' | 'rolled_back' | 'failed'
  parser_version TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  source_dates_json TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  anomalies_json TEXT NOT NULL,
  exports_json TEXT,
  created_at TEXT NOT NULL,
  published_at TEXT
);

CREATE TABLE IF NOT EXISTS sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_attempt_at TEXT,
  last_attempt_status TEXT,
  last_attempt_error TEXT,
  last_success_at TEXT,
  last_published_at TEXT,
  last_published_rev INTEGER,
  last_static_revalidate_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO sync_state (id, updated_at)
VALUES (1, '1970-01-01T00:00:00.000Z');

CREATE TABLE IF NOT EXISTS sync_runs (
  run_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL, -- 'online' | 'replay' | 'rollback'
  status TEXT NOT NULL, -- 'running' | 'completed' | 'no_change' | 'paused_budget' | 'paused_timeout' | 'failed' | 'locked'
  rev INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  rows_written INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0,
  files_checked INTEGER NOT NULL DEFAULT 0,
  files_changed INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  report_json TEXT
);

CREATE TABLE IF NOT EXISTS sync_locks (
  lock_name TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_progress (
  job_id TEXT PRIMARY KEY,
  target_rev INTEGER NOT NULL,
  mode TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  cursor_json TEXT NOT NULL,
  status TEXT NOT NULL, -- 'in_progress' | 'completed' | 'aborted'
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS d1_usage_daily (
  day TEXT PRIMARY KEY, -- 'YYYY-MM-DD' UTC
  rows_written INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- === Tables de données MVCC ===
-- Convention : une ligne est visible pour la révision R si :
-- valid_from_rev <= R AND (valid_to_rev IS NULL OR valid_to_rev > R)

CREATE TABLE IF NOT EXISTS medicament_fiches (
  cis TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  denomination TEXT NOT NULL,
  denomination_norm TEXT NOT NULL,
  forme TEXT NOT NULL,
  forme_norm TEXT NOT NULL,
  statut_amm TEXT NOT NULL,
  type_procedure TEXT NOT NULL,
  etat_commercialisation TEXT NOT NULL,
  commercialisee INTEGER NOT NULL,
  date_amm TEXT,
  statut_bdm TEXT,
  numero_eur TEXT,
  titulaires TEXT NOT NULL,
  surveillance_renforcee INTEGER NOT NULL,
  has_generique INTEGER NOT NULL DEFAULT 0,
  has_rupture INTEGER NOT NULL DEFAULT 0,
  has_tension INTEGER NOT NULL DEFAULT 0,
  is_mitm INTEGER NOT NULL DEFAULT 0,
  code_atc TEXT,
  groupe_generique_id TEXT,
  summary_json TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  PRIMARY KEY (cis, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_fiches_denom ON medicament_fiches (denomination_norm);

CREATE TABLE IF NOT EXISTS presentations (
  cip13 TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  cip7 TEXT NOT NULL,
  cis TEXT NOT NULL,
  libelle TEXT NOT NULL,
  statut_administratif TEXT NOT NULL,
  etat_commercialisation TEXT NOT NULL,
  commercialisee INTEGER NOT NULL,
  date_declaration TEXT,
  agrement_collectivites TEXT NOT NULL,
  taux_remboursement_raw TEXT,
  taux_remboursement_json TEXT NOT NULL,
  remboursee INTEGER NOT NULL,
  prix_ht TEXT,
  prix_public TEXT,
  honoraires TEXT,
  indications_remboursement TEXT,
  orphan_cis INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cip13, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_pres_cis ON presentations (cis);
CREATE INDEX IF NOT EXISTS idx_pres_cip7 ON presentations (cip7);

CREATE TABLE IF NOT EXISTS medicament_substances (
  cis TEXT NOT NULL,
  code_substance TEXT NOT NULL,
  nature TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  denomination TEXT NOT NULL,
  denomination_norm TEXT NOT NULL,
  dosage_sample TEXT,
  reference_sample TEXT,
  orphan_cis INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cis, code_substance, nature, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_sub_norm ON medicament_substances (denomination_norm);

CREATE TABLE IF NOT EXISTS medicament_voies (
  cis TEXT NOT NULL,
  voie_norm TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  voie_label TEXT NOT NULL,
  PRIMARY KEY (cis, voie_norm, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_voies_norm ON medicament_voies (voie_norm);

CREATE TABLE IF NOT EXISTS disponibilites (
  row_key TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  cis TEXT NOT NULL,
  cip13 TEXT,
  portee TEXT NOT NULL, -- 'cis' | 'cip13'
  code_statut TEXT NOT NULL,
  libelle_statut TEXT NOT NULL,
  date_debut TEXT,
  date_maj TEXT,
  date_remise_dispo TEXT,
  url_ansm TEXT,
  orphan_cis INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (row_key, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_dispo_cis ON disponibilites (cis);

CREATE TABLE IF NOT EXISTS generiques (
  groupe_id TEXT NOT NULL,
  cis TEXT NOT NULL,
  type_generique TEXT NOT NULL,
  ordre_tri TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  groupe_libelle TEXT NOT NULL,
  groupe_libelle_norm TEXT NOT NULL,
  type_libelle TEXT NOT NULL,
  orphan_cis INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (groupe_id, cis, type_generique, ordre_tri, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_gener_cis ON generiques (cis);

CREATE TABLE IF NOT EXISTS avis_has (
  cis TEXT NOT NULL,
  code_dossier_has TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  smr_json TEXT NOT NULL,
  asmr_json TEXT NOT NULL,
  liens_ct_json TEXT NOT NULL,
  last_date_avis TEXT,
  orphan_cis INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cis, code_dossier_has, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_avis_dossier ON avis_has (code_dossier_has);

CREATE TABLE IF NOT EXISTS has_liens_sans_avis (
  code_dossier_has TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  liens_json TEXT NOT NULL,
  PRIMARY KEY (code_dossier_has, valid_from_rev)
);

CREATE TABLE IF NOT EXISTS infos_importantes (
  row_key TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  cis TEXT NOT NULL,
  date_debut TEXT,
  date_fin TEXT,
  texte_brut TEXT NOT NULL,
  liens_json TEXT NOT NULL,
  orphan_cis INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (row_key, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_infos_cis ON infos_importantes (cis);

CREATE TABLE IF NOT EXISTS mitm (
  cis TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  code_atc TEXT,
  denomination TEXT NOT NULL,
  titulaire TEXT,
  exploitant TEXT,
  date_publication TEXT,
  url_bdpm TEXT,
  orphan_cis INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cis, valid_from_rev)
);

CREATE TABLE IF NOT EXISTS search_terms (
  term TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  prefix2 TEXT NOT NULL,
  term_type TEXT NOT NULL, -- 'name' | 'substance' | 'both'
  PRIMARY KEY (term, valid_from_rev)
);
CREATE INDEX IF NOT EXISTS idx_terms_p2 ON search_terms (prefix2);

CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rev INTEGER NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  cis TEXT,
  change_type TEXT NOT NULL, -- 'added' | 'updated' | 'removed'
  date_officielle TEXT,
  date_detection TEXT NOT NULL,
  summary_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changes_rev ON changes (rev, id);
CREATE INDEX IF NOT EXISTS idx_changes_cis ON changes (cis, id);
