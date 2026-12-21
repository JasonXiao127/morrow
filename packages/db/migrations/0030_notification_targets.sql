-- Pluggable external notification channels (v1.1): ntfy and generic webhook
-- targets are owned per account, keep secrets write-only, and reuse the
-- deliveries ledger with a channel + target id. Forward-only.
CREATE TABLE `notification_targets` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL,
  `kind` text NOT NULL,
  `label` text NOT NULL,
  `enabled` integer DEFAULT 1 NOT NULL,
  `privacy_mode` integer DEFAULT 0 NOT NULL,
  `config_json` text NOT NULL,
  `secret_value` text,
  `fail_count` integer DEFAULT 0 NOT NULL,
  `last_status` text,
  `last_error` text,
  `last_success_at` text,
  `rev` integer DEFAULT 1 NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  `deleted_at` text,
  CONSTRAINT `notification_targets_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE cascade,
  CONSTRAINT `notification_targets_kind_check` CHECK (`kind` in ('ntfy','webhook')),
  CONSTRAINT `notification_targets_fail_count_check` CHECK (`fail_count` >= 0),
  CONSTRAINT `notification_targets_rev_check` CHECK (`rev` >= 1)
);
--> statement-breakpoint
CREATE INDEX `notification_targets_user_idx` ON `notification_targets` (`user_id`);
--> statement-breakpoint
-- SQLite cannot alter a CHECK constraint in place, so rebuild `deliveries`
-- preserving every existing row, foreign key and index while widening the
-- accepted channels to webpush, ntfy and webhook.
CREATE TABLE `deliveries_new` (
  "id" text PRIMARY KEY NOT NULL,
  "task_id" text NOT NULL,
  "occurrence_key" text NOT NULL,
  "kind" text NOT NULL,
  "channel" text NOT NULL,
  "subscription_id" text DEFAULT '' NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" text,
  "lease_until" text,
  "claim_token" text,
  "last_status" text,
  "last_error" text,
  "sent_at" text,
  "rev" integer DEFAULT 1 NOT NULL,
  "created_at" text NOT NULL,
  "updated_at" text NOT NULL,
  "deleted_at" text,
  CONSTRAINT "deliveries_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "tasks" ("id") ON DELETE cascade,
  CONSTRAINT "deliveries_kind_check" CHECK ("kind" in ('reminder','digest','test')),
  CONSTRAINT "deliveries_channel_check" CHECK ("channel" in ('webpush','ntfy','webhook')),
  CONSTRAINT "deliveries_status_check" CHECK ("status" in ('pending','retry','sending','sent','failed','dead','skipped')),
  CONSTRAINT "deliveries_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
INSERT INTO `deliveries_new` (
  "id", "task_id", "occurrence_key", "kind", "channel", "subscription_id",
  "status", "attempts", "next_attempt_at", "lease_until", "claim_token",
  "last_status", "last_error", "sent_at", "rev", "created_at", "updated_at",
  "deleted_at"
)
SELECT
  "id", "task_id", "occurrence_key", "kind", "channel", "subscription_id",
  "status", "attempts", "next_attempt_at", "lease_until", "claim_token",
  "last_status", "last_error", "sent_at", "rev", "created_at", "updated_at",
  "deleted_at"
FROM `deliveries`;
--> statement-breakpoint
DROP TABLE `deliveries`;
--> statement-breakpoint
ALTER TABLE `deliveries_new` RENAME TO `deliveries`;
--> statement-breakpoint
CREATE UNIQUE INDEX `deliveries_dedupe_unique` ON `deliveries` (`task_id`, `occurrence_key`, `kind`, `channel`, `subscription_id`);
--> statement-breakpoint
CREATE INDEX `deliveries_due_idx` ON `deliveries` (`status`, `next_attempt_at`);
--> statement-breakpoint
CREATE INDEX `deliveries_lease_idx` ON `deliveries` (`status`, `lease_until`);
--> statement-breakpoint
CREATE INDEX `deliveries_task_idx` ON `deliveries` (`task_id`);
