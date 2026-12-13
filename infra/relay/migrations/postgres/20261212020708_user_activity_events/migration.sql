CREATE TABLE "relay_user_activity_events" (
	"user_id" varchar(191),
	"event_key" varchar(255),
	"seq" bigserial,
	"at" bigint NOT NULL,
	"kind" varchar(64) NOT NULL,
	"project_id" varchar(191),
	"project_name" varchar(255),
	"task_id" varchar(191),
	"agent" varchar(64),
	"model" varchar(191),
	"undone_at" bigint,
	"data_json" jsonb NOT NULL,
	"source_device" varchar(128),
	"updated_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_user_activity_events_pkey" PRIMARY KEY("user_id","event_key")
);
--> statement-breakpoint
CREATE INDEX "idx_relay_user_activity_events_seq" ON "relay_user_activity_events" ("user_id","seq");