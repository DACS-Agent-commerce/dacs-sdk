CREATE TABLE stdio_store_identity (identity TEXT NOT NULL, handoff_secret TEXT NOT NULL);
  CREATE TABLE stdio_handoff_ended (purchase_id TEXT PRIMARY KEY);
  CREATE TABLE stdio_saved_purchases (purchase_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record TEXT NOT NULL);
  CREATE TABLE stdio_purchase_charges (purchase_id TEXT PRIMARY KEY, charged_os TEXT NOT NULL);
