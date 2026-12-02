-- Milestone 2: integer keys and compact rows. The dex schema holds no production data yet, so it is rebuilt.
DROP SCHEMA "dex" CASCADE;
--> statement-breakpoint
CREATE SCHEMA "dex";
--> statement-breakpoint
CREATE TABLE "dex"."checkpoints" (
	"chain_id" integer NOT NULL,
	"stage" text NOT NULL,
	"cursor" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dex_checkpoints_pkey" PRIMARY KEY("chain_id","stage")
);
--> statement-breakpoint
CREATE TABLE "dex"."daily_prices" (
	"token" integer NOT NULL,
	"day" integer NOT NULL,
	"price" double precision NOT NULL,
	"confidence" real NOT NULL,
	"liquidity_usd" real,
	"volume_usd" real,
	"method" smallint NOT NULL,
	"hops" smallint NOT NULL,
	"candidates" smallint NOT NULL,
	"kept_candidates" smallint NOT NULL,
	"source_pools" integer[] NOT NULL,
	"dex_price" double precision,
	"factors" real[],
	CONSTRAINT "dex_daily_prices_pkey" PRIMARY KEY("token","day"),
	CONSTRAINT "dex_daily_prices_price_check" CHECK ("dex"."daily_prices"."price" > 0),
	CONSTRAINT "dex_daily_prices_confidence_check" CHECK ("dex"."daily_prices"."confidence" >= 0 AND "dex"."daily_prices"."confidence" <= 1)
);
--> statement-breakpoint
CREATE TABLE "dex"."days" (
	"chain_id" integer NOT NULL,
	"day" date NOT NULL,
	"close_block" bigint NOT NULL,
	"close_timestamp" bigint NOT NULL,
	"first_block" bigint NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "dex_days_pkey" PRIMARY KEY("chain_id","day")
);
--> statement-breakpoint
CREATE TABLE "dex"."hourly_bars" (
	"pool" integer NOT NULL,
	"token" integer NOT NULL,
	"quote" integer NOT NULL,
	"hour" integer NOT NULL,
	"volume_token" real NOT NULL,
	"volume_quote" real NOT NULL,
	"trade_count" integer NOT NULL,
	"dropped_count" integer NOT NULL,
	"last_price" real,
	CONSTRAINT "dex_hourly_bars_pkey" PRIMARY KEY("pool","token","quote","hour")
);
--> statement-breakpoint
CREATE TABLE "dex"."pool_days" (
	"pool" integer NOT NULL,
	"day" integer NOT NULL,
	"liquidity_usd" real,
	"state_hash" bigint NOT NULL,
	CONSTRAINT "dex_pool_days_pkey" PRIMARY KEY("pool","day")
);
--> statement-breakpoint
CREATE TABLE "dex"."pool_states" (
	"pool" integer NOT NULL,
	"day" integer NOT NULL,
	"block" bigint NOT NULL,
	"balances" real[] NOT NULL,
	"spot" double precision[] NOT NULL,
	CONSTRAINT "dex_pool_states_pkey" PRIMARY KEY("pool","day")
);
--> statement-breakpoint
CREATE TABLE "dex"."pools" (
	"id" serial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"pool_key" text NOT NULL,
	"address" text,
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"tokens" integer[] NOT NULL,
	"fee_ppm" integer,
	"created_block" bigint,
	"meta" jsonb,
	"tracked_from_day" integer
);
--> statement-breakpoint
CREATE TABLE "dex"."tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"address" text NOT NULL,
	"symbol" text,
	"decimals" smallint,
	"meta_read" boolean DEFAULT false NOT NULL,
	CONSTRAINT "dex_tokens_address_check" CHECK ("dex"."tokens"."address" ~ '^0x[0-9a-f]{40}$')
);
--> statement-breakpoint
CREATE INDEX "dex_daily_prices_day_idx" ON "dex"."daily_prices" USING btree ("day");--> statement-breakpoint
CREATE INDEX "dex_hourly_bars_hour_idx" ON "dex"."hourly_bars" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "dex_pool_days_day_idx" ON "dex"."pool_days" USING btree ("day");--> statement-breakpoint
CREATE UNIQUE INDEX "dex_pools_chain_key_idx" ON "dex"."pools" USING btree ("chain_id","pool_key");--> statement-breakpoint
CREATE INDEX "dex_pools_tokens_idx" ON "dex"."pools" USING gin ("tokens");--> statement-breakpoint
CREATE UNIQUE INDEX "dex_tokens_chain_address_idx" ON "dex"."tokens" USING btree ("chain_id","address");