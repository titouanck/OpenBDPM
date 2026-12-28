-- OpenBDPM V1.1 - Index inversé par préfixe pour la recherche et le filtre substance
-- La clé primaire (token, cis, valid_from_rev) est un B-tree trié par token :
-- zéro index secondaire (writeFactor = 1) et lectures D1 divisées par ~100.

CREATE TABLE IF NOT EXISTS search_tokens (
  token TEXT NOT NULL,
  cis TEXT NOT NULL,
  valid_from_rev INTEGER NOT NULL,
  valid_to_rev INTEGER,
  content_hash TEXT NOT NULL,
  kind INTEGER NOT NULL, -- 1=name, 2=substance, 3=both
  PRIMARY KEY (token, cis, valid_from_rev)
);
