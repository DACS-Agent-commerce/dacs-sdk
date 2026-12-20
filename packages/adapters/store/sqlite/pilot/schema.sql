CREATE TABLE requests (
  key ANY PRIMARY KEY CHECK (typeof(key) IN ('text', 'blob')),
  input_digest ANY NOT NULL CHECK (typeof(input_digest) IN ('text', 'blob'))
) STRICT;

CREATE TABLE heads (
  stream ANY PRIMARY KEY CHECK (typeof(stream) IN ('text', 'blob')),
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND 9007199254740991),
  tail ANY NOT NULL CHECK (typeof(tail) IN ('text', 'blob'))
) STRICT;

CREATE TABLE resources (
  resource ANY PRIMARY KEY CHECK (typeof(resource) IN ('text', 'blob')),
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND 9007199254740991),
  holder ANY NOT NULL CHECK (typeof(holder) IN ('text', 'blob')),
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991)
) STRICT;

CREATE TABLE tickets (
  ticket ANY PRIMARY KEY CHECK (typeof(ticket) IN ('text', 'blob')),
  consumed_at INTEGER CHECK (consumed_at > 0)
) STRICT;

CREATE TABLE observations (
  resource ANY NOT NULL CHECK (typeof(resource) IN ('text', 'blob')),
  generation INTEGER NOT NULL,
  id ANY NOT NULL CHECK (typeof(id) IN ('text', 'blob')),
  body ANY NOT NULL CHECK (typeof(body) IN ('text', 'blob')),
  PRIMARY KEY (resource, generation, id)
) STRICT;

CREATE TABLE pilot_meta (
  seq INTEGER NOT NULL CHECK (seq >= 0)
) STRICT;

INSERT INTO pilot_meta(seq) VALUES (0);
