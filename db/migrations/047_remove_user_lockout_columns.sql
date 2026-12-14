-- =============================================================================
-- Remove duplicate lockout columns from users table
-- BUG-07-01: Unify login lockout to login_throttles table only
-- The users.failed_login_attempts and users.locked_until columns duplicate
-- the functionality in login_throttles and create a user-existence oracle.
-- =============================================================================

-- Backfill any existing locks from users table to login_throttles (optional)
-- For now, just let them expire naturally since login_throttles has its own expiry

-- Remove the duplicate columns
ALTER TABLE users DROP COLUMN IF EXISTS failed_login_attempts;
ALTER TABLE users DROP COLUMN IF EXISTS locked_until;

-- Update comment
COMMENT ON TABLE users IS 'حساب‌های کاربری سایت (آگهی‌دهنده/خواننده) — قفل ورود در login_throttles';