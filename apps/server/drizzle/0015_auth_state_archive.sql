CREATE TABLE `auth_state_archive` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`batch` text NOT NULL,
	`reason` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	`archived_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `auth_state_archive_batch_idx` ON `auth_state_archive` (`batch`);
