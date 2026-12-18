-- Membership screening: server rules to accept, join questions, and answers.

ALTER TABLE guilds ADD COLUMN IF NOT EXISTS screening_enabled BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS guild_rules (
  id          TEXT PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS guild_rules_guild ON guild_rules (guild_id, position);

CREATE TABLE IF NOT EXISTS guild_onboarding_questions (
  id         TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  prompt     TEXT NOT NULL,
  options    JSONB NOT NULL DEFAULT '[]'::jsonb,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS guild_onboarding_questions_guild
  ON guild_onboarding_questions (guild_id, position);

CREATE TABLE IF NOT EXISTS guild_rule_acceptances (
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  accepted_at BIGINT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS guild_onboarding_answers (
  guild_id     TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question_id  TEXT NOT NULL REFERENCES guild_onboarding_questions(id) ON DELETE CASCADE,
  option_index INTEGER NOT NULL,
  answered_at  BIGINT NOT NULL,
  PRIMARY KEY (guild_id, user_id, question_id)
);
