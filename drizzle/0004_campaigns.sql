CREATE TYPE "public"."campaign_audit_action" AS ENUM('create', 'update', 'delete', 'restore', 'status_change', 'purge');--> statement-breakpoint
CREATE TYPE "public"."campaign_field_type" AS ENUM('text', 'textarea', 'number', 'date', 'select', 'multiselect', 'boolean', 'email', 'phone');--> statement-breakpoint
CREATE TYPE "public"."campaign_role" AS ENUM('owner', 'supervisor', 'contributor', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."campaign_status" AS ENUM('draft', 'open', 'closed', 'archived');--> statement-breakpoint
CREATE TYPE "public"."submission_status" AS ENUM('draft', 'submitted', 'approved', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('user', 'admin');--> statement-breakpoint
CREATE TABLE "campaign_audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"submission_id" uuid,
	"actor_id" uuid,
	"action" "campaign_audit_action" NOT NULL,
	"entity" varchar(32) NOT NULL,
	"snapshot" jsonb,
	"note" varchar(500),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "campaign_collaborators" (
	"campaign_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "campaign_role" DEFAULT 'contributor' NOT NULL,
	"added_by_id" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_collaborators_pkey" UNIQUE("campaign_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "campaign_fields" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"key" varchar(64) NOT NULL,
	"label" varchar(200) NOT NULL,
	"type" "campaign_field_type" DEFAULT 'text' NOT NULL,
	"required" boolean DEFAULT false NOT NULL,
	"options" jsonb,
	"placeholder" varchar(200),
	"help_text" varchar(500),
	"section" varchar(100),
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_fields_campaign_key" UNIQUE("campaign_id","key")
);
--> statement-breakpoint
CREATE TABLE "campaign_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"status" "submission_status" DEFAULT 'submitted' NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"area" varchar(100),
	"submitted_by_id" uuid,
	"submitted_by_name" varchar(150),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by_id" uuid
);
--> statement-breakpoint
CREATE TABLE "campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(150) NOT NULL,
	"slug" varchar(160) NOT NULL,
	"description" text,
	"status" "campaign_status" DEFAULT 'draft' NOT NULL,
	"client_name" varchar(150),
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"owner_id" uuid NOT NULL,
	"allow_public_submissions" boolean DEFAULT false NOT NULL,
	"public_token" varchar(40),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "campaigns_slug_unique" UNIQUE("slug"),
	CONSTRAINT "campaigns_public_token_unique" UNIQUE("public_token")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "role" "user_role" DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "campaign_audit_log" ADD CONSTRAINT "campaign_audit_log_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_audit_log" ADD CONSTRAINT "campaign_audit_log_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_collaborators" ADD CONSTRAINT "campaign_collaborators_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_collaborators" ADD CONSTRAINT "campaign_collaborators_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_collaborators" ADD CONSTRAINT "campaign_collaborators_added_by_id_users_id_fk" FOREIGN KEY ("added_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_fields" ADD CONSTRAINT "campaign_fields_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_submissions" ADD CONSTRAINT "campaign_submissions_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_submissions" ADD CONSTRAINT "campaign_submissions_submitted_by_id_users_id_fk" FOREIGN KEY ("submitted_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_submissions" ADD CONSTRAINT "campaign_submissions_deleted_by_id_users_id_fk" FOREIGN KEY ("deleted_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_audit_campaign_idx" ON "campaign_audit_log" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "campaign_audit_submission_idx" ON "campaign_audit_log" USING btree ("submission_id");--> statement-breakpoint
CREATE INDEX "campaign_collaborators_user_idx" ON "campaign_collaborators" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "campaign_fields_campaign_idx" ON "campaign_fields" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "campaign_submissions_campaign_idx" ON "campaign_submissions" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "campaign_submissions_status_idx" ON "campaign_submissions" USING btree ("campaign_id","status");--> statement-breakpoint
CREATE INDEX "campaign_submissions_author_idx" ON "campaign_submissions" USING btree ("submitted_by_id");--> statement-breakpoint
CREATE INDEX "campaigns_owner_idx" ON "campaigns" USING btree ("owner_id");