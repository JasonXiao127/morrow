-- Owner-only MCP bearer tokens in a real table (ADR-01 / plan §2.1).
-- Only SHA-256 hashes are stored; plaintext is returned once at mint time.
CREATE TABLE `mcp_tokens` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
  `name` text NOT NULL,
  `token_hash` text NOT NULL,
  `scopes` text NOT NULL DEFAULT '[]',
  `created_at` text NOT NULL,
  `expires_at` text,
  `last_used_at` text,
  `revoked_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_tokens_hash_unique` ON `mcp_tokens` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `mcp_tokens_user_idx` ON `mcp_tokens` (`user_id`);
--> statement-breakpoint
-- Migrate the legacy settings array when an owner exists. A workspace without
-- an owner cannot have a valid bearer token, so nothing is lost.
INSERT OR IGNORE INTO `mcp_tokens`
  (`id`, `user_id`, `name`, `token_hash`, `scopes`, `created_at`,
   `expires_at`, `last_used_at`, `revoked_at`)
SELECT
  json_extract(j.value, '$.id'),
  (SELECT `id` FROM `users`
    WHERE `role` = 'owner' AND `deleted_at` IS NULL
    ORDER BY `created_at` ASC, `id` ASC LIMIT 1),
  COALESCE(json_extract(j.value, '$.name'), 'primary'),
  json_extract(j.value, '$.tokenHash'),
  COALESCE(json_extract(j.value, '$.scopes'), '[]'),
  COALESCE(json_extract(j.value, '$.createdAt'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  json_extract(j.value, '$.expiresAt'),
  json_extract(j.value, '$.lastUsedAt'),
  json_extract(j.value, '$.revokedAt')
FROM `settings` s, json_each(s.value) j
WHERE s.key = 'mcp.tokens.v1'
  AND s.deleted_at IS NULL
  AND json_extract(j.value, '$.id') IS NOT NULL
  AND json_extract(j.value, '$.tokenHash') IS NOT NULL
  AND EXISTS (SELECT 1 FROM `users` WHERE `role` = 'owner' AND `deleted_at` IS NULL);
--> statement-breakpoint
DELETE FROM `settings` WHERE `key` = 'mcp.tokens.v1';
