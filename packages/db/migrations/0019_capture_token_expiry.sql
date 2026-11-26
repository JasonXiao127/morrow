-- Bound the lifetime of capture and CalDAV credentials (0019).
--
-- A token minted from a stolen session used to remain valid forever. New
-- tokens receive an expiry; existing rows stay NULL so upgrades do not break
-- configured Shortcuts or CalDAV clients. Verification treats NULL as
-- "never expires", preserving legacy behaviour until the token is rotated.
ALTER TABLE `capture_tokens`
  ADD COLUMN `expires_at` text;
