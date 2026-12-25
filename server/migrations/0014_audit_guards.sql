-- Replay and event-order guards for two-factor sign-in and Stripe subscription
-- updates. Both columns have safe defaults so existing rows upgrade in place.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_event_at BIGINT NOT NULL DEFAULT 0;
