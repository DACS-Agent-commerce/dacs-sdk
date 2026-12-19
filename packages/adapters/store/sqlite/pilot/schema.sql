CREATE TABLE requests (
  key TEXT PRIMARY KEY,
  input_digest TEXT NOT NULL
) STRICT;

CREATE TABLE heads (
  stream TEXT PRIMARY KEY,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND 9007199254740991),
  tail TEXT NOT NULL
) STRICT;

CREATE TABLE resources (
  resource TEXT PRIMARY KEY,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND 9007199254740991),
  holder TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991)
) STRICT;

CREATE TABLE tickets (
  ticket TEXT PRIMARY KEY,
  consumed_at INTEGER CHECK (consumed_at > 0)
) STRICT;

CREATE TABLE observations (
  resource TEXT NOT NULL,
  generation INTEGER NOT NULL,
  id TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (resource, generation, id)
) STRICT;

CREATE TABLE pilot_meta (
  seq INTEGER NOT NULL CHECK (seq >= 0)
) STRICT;

INSERT INTO pilot_meta(seq) VALUES (0);
