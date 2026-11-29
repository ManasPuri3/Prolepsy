CREATE TABLE "fundamentals_filings" (
	"accession" varchar(25) NOT NULL,
	"cik" varchar(20) NOT NULL,
	"form" varchar(20) NOT NULL,
	"filed_date" date NOT NULL,
	"status" varchar(10) DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fundamentals_filings_accession_cik_pk" PRIMARY KEY("accession","cik")
);
--> statement-breakpoint
CREATE TABLE "fundamentals_refresh_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_scanned_index_date" date NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "ff_status_idx" ON "fundamentals_filings" USING btree ("status");