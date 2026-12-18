-- Snapshot of the source message on a forwarded copy.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS forwarded_from JSONB;
