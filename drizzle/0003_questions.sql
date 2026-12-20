CREATE TABLE `questions` (
	`state_id` text NOT NULL,
	`id` text NOT NULL,
	`items` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`answers` text,
	`answered_by` text,
	`answered_at` text,
	`answer_seq` integer,
	PRIMARY KEY(`state_id`, `id`),
	FOREIGN KEY (`state_id`) REFERENCES `states`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `states` ADD `question_id` text;