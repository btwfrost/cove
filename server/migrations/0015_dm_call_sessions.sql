-- Shared call state for missed-call decisions across machines.
-- The first person in an empty DM or group voice room starts a new call.
-- A row in dm_call_joins proves that the person joined the call, so a hang-up
-- after the answer is never recorded as a missed call.
CREATE TABLE IF NOT EXISTS dm_call_sessions (
  room_id    TEXT PRIMARY KEY,
  caller_id  TEXT NOT NULL,
  started_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS dm_call_joins (
  room_id   TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  joined_at BIGINT NOT NULL,
  PRIMARY KEY (room_id, user_id)
);
