CREATE TABLE `connections` (
	`state_a` text NOT NULL,
	`state_b` text NOT NULL,
	`description_from_a` text NOT NULL,
	`description_from_b` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_by` text NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	PRIMARY KEY(`state_a`, `state_b`),
	FOREIGN KEY (`state_a`) REFERENCES `states`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`state_b`) REFERENCES `states`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `connections_state_b_idx` ON `connections` (`state_b`);