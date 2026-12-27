-- Remove call state with the account or DM that owns it. Cascades cover
-- account deletion; the trigger covers every path that deletes a DM row.
DELETE FROM dm_call_joins j
 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = j.user_id)
    OR NOT EXISTS (SELECT 1 FROM dms d WHERE 'dm:' || d.id = j.room_id);

DELETE FROM dm_call_sessions s
 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = s.caller_id)
    OR NOT EXISTS (SELECT 1 FROM dms d WHERE 'dm:' || d.id = s.room_id);

ALTER TABLE dm_call_sessions
  ADD CONSTRAINT dm_call_sessions_caller_fk
  FOREIGN KEY (caller_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE dm_call_joins
  ADD CONSTRAINT dm_call_joins_user_fk
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS dm_call_sessions_caller_idx ON dm_call_sessions (caller_id);
CREATE INDEX IF NOT EXISTS dm_call_joins_user_idx ON dm_call_joins (user_id);

CREATE OR REPLACE FUNCTION cove_clean_dm_call_state() RETURNS trigger AS $$
BEGIN
  DELETE FROM dm_call_joins WHERE room_id = 'dm:' || OLD.id;
  DELETE FROM dm_call_sessions WHERE room_id = 'dm:' || OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS dms_clean_call_state ON dms;
CREATE TRIGGER dms_clean_call_state
  AFTER DELETE ON dms
  FOR EACH ROW EXECUTE FUNCTION cove_clean_dm_call_state();
