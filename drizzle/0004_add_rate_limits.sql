CREATE TABLE "rate_limits" (
	"key" varchar(64) PRIMARY KEY NOT NULL,
	"tokens" numeric(16, 8) NOT NULL,
	"updatedAt" timestamp with time zone NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_limits_key_format" CHECK (char_length("rate_limits"."key") = 64 AND "rate_limits"."key" !~ '[^0-9a-f]'),
	CONSTRAINT "rate_limits_tokens_range" CHECK ("rate_limits"."tokens" >= 0 AND "rate_limits"."tokens" <= 99999999.99999999),
	CONSTRAINT "rate_limits_time_order" CHECK (isfinite("rate_limits"."updatedAt") AND isfinite("rate_limits"."expiresAt") AND "rate_limits"."expiresAt" >= "rate_limits"."updatedAt")
);
--> statement-breakpoint
CREATE INDEX "rate_limits_expires_at_idx" ON "rate_limits" USING btree ("expiresAt");