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
ALTER TABLE `states` ADD `question_id` text;--> statement-breakpoint
UPDATE `states` SET `question_id` = 'q_' || lower(hex(randomblob(9))) WHERE `status` = 'waiting';
--> statement-breakpoint
INSERT INTO `questions` (`state_id`, `id`, `items`, `created_by`) SELECT `id`, `question_id`, '[]', 'migration' FROM `states` WHERE `status` = 'waiting';
