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
	"chain_id" integer NOT NULL,
	"token" text NOT NULL,
	"day" date NOT NULL,
	"timestamp" bigint NOT NULL,
	"block" bigint NOT NULL,
	"price" double precision NOT NULL,
	"confidence" double precision NOT NULL,
	"liquidity_usd" double precision,
	"volume_usd" double precision,
	"method" text NOT NULL,
	"hops" smallint NOT NULL,
	"source_pools" text[] NOT NULL,
	"dex_price" double precision,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "dex_daily_prices_pkey" PRIMARY KEY("chain_id","token","day"),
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
	"chain_id" integer NOT NULL,
	"pool_id" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"quote" text NOT NULL,
	"volume_token" double precision NOT NULL,
	"volume_quote" double precision NOT NULL,
	"trade_count" integer NOT NULL,
	"dropped_count" integer NOT NULL,
	"last_price" double precision,
	"last_trade_block" bigint,
	CONSTRAINT "dex_hourly_bars_pkey" PRIMARY KEY("chain_id","pool_id","token","quote","hour")
);
--> statement-breakpoint
CREATE TABLE "dex"."pool_states" (
	"chain_id" integer NOT NULL,
	"pool_id" text NOT NULL,
	"day" date NOT NULL,
	"block" bigint NOT NULL,
	"balances" double precision[] NOT NULL,
	"spot" jsonb NOT NULL,
	"liquidity_usd" double precision,
	"state_hash" text NOT NULL,
	CONSTRAINT "dex_pool_states_pkey" PRIMARY KEY("chain_id","pool_id","day")
);
--> statement-breakpoint
CREATE TABLE "dex"."pools" (
	"chain_id" integer NOT NULL,
	"pool_id" text NOT NULL,
	"address" text NOT NULL,
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"tokens" text[] NOT NULL,
	"fee_ppm" integer,
	"created_block" bigint,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "dex_pools_pkey" PRIMARY KEY("chain_id","pool_id")
);
--> statement-breakpoint
CREATE TABLE "dex"."tokens" (
	"chain_id" integer NOT NULL,
	"address" text NOT NULL,
	"symbol" text,
	"decimals" smallint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dex_tokens_pkey" PRIMARY KEY("chain_id","address"),
	CONSTRAINT "dex_tokens_address_check" CHECK ("dex"."tokens"."address" ~ '^0x[0-9a-f]{40}$')
);
--> statement-breakpoint
CREATE INDEX "dex_daily_prices_day_idx" ON "dex"."daily_prices" USING btree ("chain_id","day");--> statement-breakpoint
CREATE INDEX "dex_hourly_bars_hour_idx" ON "dex"."hourly_bars" USING btree ("chain_id","hour");--> statement-breakpoint
CREATE INDEX "dex_pool_states_day_idx" ON "dex"."pool_states" USING btree ("chain_id","day");--> statement-breakpoint
CREATE INDEX "dex_pools_tokens_idx" ON "dex"."pools" USING gin ("tokens");