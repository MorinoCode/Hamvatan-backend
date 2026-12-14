ALTER TABLE two_factor_challenges
  ADD COLUMN IF NOT EXISTS attempts smallint NOT NULL DEFAULT 0;
