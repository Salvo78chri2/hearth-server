import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  pgEnum,
  integer,
  boolean,
  jsonb,
  index,
  unique,
} from 'drizzle-orm/pg-core';
import { users } from './users.js';

// ---------------------------------------------------------------------------
// Campaign data-collection module
//
// Goal: a solid, scalable replacement for ad-hoc Google Forms / Excel sheets
// used to gather information from clients joining a marketing campaign
// (vetrofanie, training days, ...). Designed around three pain points of the
// old spreadsheet workflow:
//   1. Scalability   -> each campaign defines its OWN set of fields (form
//                       builder), so a new campaign needs no schema change.
//   2. Access control-> per-campaign roles (owner / supervisor / contributor /
//                       viewer) on top of a platform-level admin flag.
//   3. No data loss  -> submissions are NEVER hard-deleted by normal flows
//                       (soft delete), and every create/update/delete is
//                       recorded in an immutable audit log with a full
//                       snapshot, so any accidental change is recoverable.
// ---------------------------------------------------------------------------

// Lifecycle of a campaign.
export const campaignStatusEnum = pgEnum('campaign_status', [
  'draft',
  'open',
  'closed',
  'archived',
]);

// Per-campaign collaborator roles.
//  - owner       : full control (settings, fields, collaborators, purge)
//  - supervisor  : manage submissions (edit/delete/restore/approve), export
//  - contributor : area manager — create submissions and edit their own
//  - viewer      : read-only (e.g. external trade-marketing partner) + export
export const campaignRoleEnum = pgEnum('campaign_role', [
  'owner',
  'supervisor',
  'contributor',
  'viewer',
]);

// Supported form field types for the dynamic form builder.
export const campaignFieldTypeEnum = pgEnum('campaign_field_type', [
  'text',
  'textarea',
  'number',
  'date',
  'select',
  'multiselect',
  'boolean',
  'email',
  'phone',
]);

// Review lifecycle of a single submission (row).
export const submissionStatusEnum = pgEnum('submission_status', [
  'draft',
  'submitted',
  'approved',
  'rejected',
]);

// Actions captured by the audit log.
export const auditActionEnum = pgEnum('campaign_audit_action', [
  'create',
  'update',
  'delete',
  'restore',
  'status_change',
  'purge',
]);

export const campaigns = pgTable(
  'campaigns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 150 }).notNull(),
    // URL-safe identifier used for the external link (xxxx.difar.it/c/<slug>).
    slug: varchar('slug', { length: 160 }).notNull().unique(),
    description: text('description'),
    status: campaignStatusEnum('status').notNull().default('draft'),
    // Partner brand / company the data is collected for (used in reports).
    clientName: varchar('client_name', { length: 150 }),
    startsAt: timestamp('starts_at', { withTimezone: true }),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    // When true, anonymous submissions are accepted via the public token link.
    allowPublicSubmissions: boolean('allow_public_submissions')
      .notNull()
      .default(false),
    // Opaque token embedded in the public submission link (Google-Form-like).
    publicToken: varchar('public_token', { length: 40 }).unique(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [index('campaigns_owner_idx').on(t.ownerId)]
);

export const campaignFields = pgTable(
  'campaign_fields',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    // Machine key used as the property name inside submission.data.
    key: varchar('key', { length: 64 }).notNull(),
    label: varchar('label', { length: 200 }).notNull(),
    type: campaignFieldTypeEnum('type').notNull().default('text'),
    required: boolean('required').notNull().default(false),
    // For select / multiselect: JSON array of allowed string options.
    options: jsonb('options').$type<string[]>(),
    placeholder: varchar('placeholder', { length: 200 }),
    helpText: varchar('help_text', { length: 500 }),
    // Optional grouping (e.g. "Anagrafica", "Vetrofania", or area NORD/CENTRO).
    section: varchar('section', { length: 100 }),
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('campaign_fields_campaign_key').on(t.campaignId, t.key),
    index('campaign_fields_campaign_idx').on(t.campaignId),
  ]
);

export const campaignCollaborators = pgTable(
  'campaign_collaborators',
  {
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: campaignRoleEnum('role').notNull().default('contributor'),
    addedById: uuid('added_by_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    addedAt: timestamp('added_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('campaign_collaborators_pkey').on(t.campaignId, t.userId),
    index('campaign_collaborators_user_idx').on(t.userId),
  ]
);

export const campaignSubmissions = pgTable(
  'campaign_submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    status: submissionStatusEnum('status').notNull().default('submitted'),
    // Field values keyed by campaign_fields.key.
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    // Optional fast-filter column (e.g. NORD/CENTRO/CAMPANIA/SUD) for reports.
    area: varchar('area', { length: 100 }),
    // Author. Null for anonymous public submissions.
    submittedById: uuid('submitted_by_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    // Display snapshot of author name (survives user changes / public submits).
    submittedByName: varchar('submitted_by_name', { length: 150 }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Soft delete — rows are hidden, not destroyed.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedById: uuid('deleted_by_id').references(() => users.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    index('campaign_submissions_campaign_idx').on(t.campaignId),
    index('campaign_submissions_status_idx').on(t.campaignId, t.status),
    index('campaign_submissions_author_idx').on(t.submittedById),
  ]
);

// Immutable trail of every change. The snapshot preserves enough state to
// reconstruct a row even after a hard purge, so accidental loss is always
// recoverable. There is intentionally NO foreign key on submissionId so audit
// history outlives the rows it describes.
export const campaignAuditLog = pgTable(
  'campaign_audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    submissionId: uuid('submission_id'),
    actorId: uuid('actor_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    action: auditActionEnum('action').notNull(),
    entity: varchar('entity', { length: 32 }).notNull(),
    // Full state captured at the time of the action (before/after as relevant).
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>(),
    note: varchar('note', { length: 500 }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index('campaign_audit_campaign_idx').on(t.campaignId),
    index('campaign_audit_submission_idx').on(t.submissionId),
  ]
);
