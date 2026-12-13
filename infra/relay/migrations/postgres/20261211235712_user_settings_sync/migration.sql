CREATE TABLE "relay_user_settings_sync" (
	"user_id" varchar(191) PRIMARY KEY,
	"version" integer DEFAULT 1 NOT NULL,
	"payload_json" jsonb NOT NULL,
	"updated_by_device" varchar(128),
	"updated_at" varchar(64) NOT NULL
);
