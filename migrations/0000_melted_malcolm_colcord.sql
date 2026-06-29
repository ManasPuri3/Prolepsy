CREATE TABLE "balance_sheets" (
	"ticker" varchar(10) NOT NULL,
	"period_end" date NOT NULL,
	"period_type" varchar(10) NOT NULL,
	"total_assets" bigint,
	"current_assets" bigint,
	"cash_and_equivalents" bigint,
	"total_liabilities" bigint,
	"current_liabilities" bigint,
	"total_debt" bigint,
	"long_term_debt" bigint,
	"total_equity" bigint,
	"book_value_per_share" double precision,
	"tangible_book_value" bigint,
	"goodwill_and_intangibles" bigint,
	"fetched_at" timestamp with time zone,
	CONSTRAINT "balance_sheets_ticker_period_end_period_type_pk" PRIMARY KEY("ticker","period_end","period_type")
);
--> statement-breakpoint
CREATE TABLE "cash_flow_statements" (
	"ticker" varchar(10) NOT NULL,
	"period_end" date NOT NULL,
	"period_type" varchar(10) NOT NULL,
	"operating_cash_flow" bigint,
	"capital_expenditures" bigint,
	"free_cash_flow" bigint,
	"dividends_paid" bigint,
	"fetched_at" timestamp with time zone,
	CONSTRAINT "cash_flow_statements_ticker_period_end_period_type_pk" PRIMARY KEY("ticker","period_end","period_type")
);
--> statement-breakpoint
CREATE TABLE "factor_scores" (
	"ticker" varchar(10) NOT NULL,
	"computed_date" date NOT NULL,
	"factor" varchar(50) NOT NULL,
	"score" double precision,
	"completeness" double precision,
	"peer_sector" varchar(100),
	"peer_size" varchar(10),
	"peer_n" integer,
	"sub_scores" jsonb,
	CONSTRAINT "factor_scores_ticker_computed_date_factor_pk" PRIMARY KEY("ticker","computed_date","factor")
);
--> statement-breakpoint
CREATE TABLE "income_statements" (
	"ticker" varchar(10) NOT NULL,
	"period_end" date NOT NULL,
	"period_type" varchar(10) NOT NULL,
	"fiscal_year" integer,
	"fiscal_quarter" smallint,
	"revenue" bigint,
	"cost_of_revenue" bigint,
	"gross_profit" bigint,
	"operating_income" bigint,
	"ebitda" bigint,
	"interest_expense" bigint,
	"net_income" bigint,
	"eps_diluted" double precision,
	"shares_diluted" bigint,
	"fetched_at" timestamp with time zone,
	CONSTRAINT "income_statements_ticker_period_end_period_type_pk" PRIMARY KEY("ticker","period_end","period_type")
);
--> statement-breakpoint
CREATE TABLE "prices" (
	"ticker" varchar(10) NOT NULL,
	"date" date NOT NULL,
	"open" double precision,
	"high" double precision,
	"low" double precision,
	"close" double precision,
	"adj_close" double precision,
	"volume" bigint,
	CONSTRAINT "prices_ticker_date_pk" PRIMARY KEY("ticker","date")
);
--> statement-breakpoint
CREATE TABLE "securities" (
	"ticker" varchar(10) PRIMARY KEY NOT NULL,
	"name" varchar(255) NOT NULL,
	"exchange" varchar(50),
	"gics_sector" varchar(100),
	"gics_sector_code" smallint,
	"gics_industry_group" varchar(100),
	"gics_industry" varchar(100),
	"gics_sub_industry" varchar(100),
	"size_bucket" varchar(10),
	"shares_outstanding" bigint,
	"cik" varchar(20),
	"is_active" boolean DEFAULT true,
	"profile_updated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "balance_sheets" ADD CONSTRAINT "balance_sheets_ticker_securities_ticker_fk" FOREIGN KEY ("ticker") REFERENCES "public"."securities"("ticker") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_flow_statements" ADD CONSTRAINT "cash_flow_statements_ticker_securities_ticker_fk" FOREIGN KEY ("ticker") REFERENCES "public"."securities"("ticker") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_scores" ADD CONSTRAINT "factor_scores_ticker_securities_ticker_fk" FOREIGN KEY ("ticker") REFERENCES "public"."securities"("ticker") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "income_statements" ADD CONSTRAINT "income_statements_ticker_securities_ticker_fk" FOREIGN KEY ("ticker") REFERENCES "public"."securities"("ticker") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prices" ADD CONSTRAINT "prices_ticker_securities_ticker_fk" FOREIGN KEY ("ticker") REFERENCES "public"."securities"("ticker") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bs_ticker_type_end_idx" ON "balance_sheets" USING btree ("ticker","period_type","period_end");--> statement-breakpoint
CREATE INDEX "cf_ticker_type_end_idx" ON "cash_flow_statements" USING btree ("ticker","period_type","period_end");--> statement-breakpoint
CREATE INDEX "fs_ticker_factor_date_idx" ON "factor_scores" USING btree ("ticker","factor","computed_date");--> statement-breakpoint
CREATE INDEX "fs_date_factor_idx" ON "factor_scores" USING btree ("computed_date","factor");--> statement-breakpoint
CREATE INDEX "is_ticker_type_end_idx" ON "income_statements" USING btree ("ticker","period_type","period_end");--> statement-breakpoint
CREATE INDEX "prices_ticker_date_idx" ON "prices" USING btree ("ticker","date");--> statement-breakpoint
CREATE INDEX "sec_sector_size_idx" ON "securities" USING btree ("gics_sector","size_bucket");