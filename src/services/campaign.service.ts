import { randomBytes } from 'node:crypto';

// ---------------------------------------------------------------------------
// Campaign service — pure helpers (no DB / no Fastify) so they are trivially
// unit-testable, mirroring auth.service.ts.
// ---------------------------------------------------------------------------

export type CampaignRole = 'owner' | 'supervisor' | 'contributor' | 'viewer';

export type CampaignCapability =
  | 'view'
  | 'submit'
  | 'editOwn'
  | 'editAny'
  | 'delete'
  | 'restore'
  | 'changeStatus'
  | 'export'
  | 'manage'
  | 'purge';

// Capabilities granted by each per-campaign role. Higher roles are supersets.
const CAPABILITIES: Record<CampaignRole, ReadonlySet<CampaignCapability>> = {
  viewer: new Set(['view', 'export']),
  contributor: new Set(['view', 'export', 'submit', 'editOwn']),
  supervisor: new Set([
    'view',
    'export',
    'submit',
    'editOwn',
    'editAny',
    'delete',
    'restore',
    'changeStatus',
  ]),
  owner: new Set([
    'view',
    'export',
    'submit',
    'editOwn',
    'editAny',
    'delete',
    'restore',
    'changeStatus',
    'manage',
    'purge',
  ]),
};

export function can(
  role: CampaignRole | null,
  capability: CampaignCapability
): boolean {
  if (!role) return false;
  return CAPABILITIES[role].has(capability);
}

// Resolve the effective role of a user against a campaign. Platform admins and
// the campaign owner always act as 'owner'; otherwise the explicit
// collaborator role (if any) applies.
export function resolveCampaignRole(opts: {
  isPlatformAdmin: boolean;
  isOwner: boolean;
  collaboratorRole: CampaignRole | null;
}): CampaignRole | null {
  if (opts.isPlatformAdmin || opts.isOwner) return 'owner';
  return opts.collaboratorRole;
}

// Convert a campaign name into a URL-safe slug for the external link.
export function slugify(input: string): string {
  const base = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 140);
  return base || 'campaign';
}

// Opaque, URL-safe token for the public submission link.
export function generatePublicToken(): string {
  return randomBytes(18).toString('base64url');
}

// Machine keys must be safe to use as JSON property names and CSV-friendly.
export function isValidFieldKey(key: string): boolean {
  return /^[a-z][a-z0-9_]{0,63}$/.test(key);
}

export type CampaignFieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'date'
  | 'select'
  | 'multiselect'
  | 'boolean'
  | 'email'
  | 'phone';

export interface FieldDef {
  key: string;
  label: string;
  type: CampaignFieldType;
  required: boolean;
  options?: string[] | null;
}

export interface ValidationResult {
  valid: boolean;
  errors: Record<string, string>;
  data: Record<string, unknown>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

// Validate & normalise a submission payload against the campaign's field
// definitions. Unknown keys are dropped so stored data stays clean; only
// defined fields are persisted.
export function validateSubmissionData(
  fields: FieldDef[],
  input: Record<string, unknown>
): ValidationResult {
  const errors: Record<string, string> = {};
  const data: Record<string, unknown> = {};

  for (const field of fields) {
    const raw = input[field.key];

    if (isEmpty(raw)) {
      if (field.required) errors[field.key] = `${field.label} è obbligatorio`;
      continue;
    }

    switch (field.type) {
      case 'text':
      case 'textarea':
      case 'phone': {
        data[field.key] = String(raw).trim();
        break;
      }
      case 'email': {
        const value = String(raw).trim();
        if (!EMAIL_RE.test(value)) {
          errors[field.key] = `${field.label}: email non valida`;
        } else {
          data[field.key] = value;
        }
        break;
      }
      case 'number': {
        const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
        if (Number.isNaN(num)) {
          errors[field.key] = `${field.label}: valore numerico non valido`;
        } else {
          data[field.key] = num;
        }
        break;
      }
      case 'boolean': {
        const value = normaliseBoolean(raw);
        if (value === null) {
          errors[field.key] = `${field.label}: valore non valido`;
        } else {
          data[field.key] = value;
        }
        break;
      }
      case 'date': {
        const value = String(raw).trim();
        if (Number.isNaN(Date.parse(value))) {
          errors[field.key] = `${field.label}: data non valida`;
        } else {
          data[field.key] = value;
        }
        break;
      }
      case 'select': {
        const value = String(raw).trim();
        if (field.options && !field.options.includes(value)) {
          errors[field.key] = `${field.label}: opzione non valida`;
        } else {
          data[field.key] = value;
        }
        break;
      }
      case 'multiselect': {
        const arr = Array.isArray(raw)
          ? raw.map((v) => String(v).trim())
          : String(raw)
              .split(',')
              .map((v) => v.trim())
              .filter(Boolean);
        const invalid =
          field.options && arr.some((v) => !field.options!.includes(v));
        if (invalid) {
          errors[field.key] = `${field.label}: una o più opzioni non valide`;
        } else {
          data[field.key] = arr;
        }
        break;
      }
    }
  }

  return { valid: Object.keys(errors).length === 0, data, errors };
}

function normaliseBoolean(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (['true', '1', 'si', 'sì', 'yes'].includes(s)) return true;
  if (['false', '0', 'no'].includes(s)) return false;
  return null;
}

// ---------------------------------------------------------------------------
// CSV report building (for export to external service companies)
// ---------------------------------------------------------------------------

export interface CsvSubmissionRow {
  id: string;
  status: string;
  area: string | null;
  submittedByName: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  deletedAt?: Date | string | null;
  data: Record<string, unknown>;
}

function csvEscape(value: unknown, delimiter: string): string {
  if (value === undefined || value === null) return '';
  let s: string;
  if (Array.isArray(value)) s = value.join(', ');
  else if (value instanceof Date) s = value.toISOString();
  else s = String(value);
  if (s.includes('"') || s.includes('\n') || s.includes('\r') || s.includes(delimiter)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

// Build a UTF-8 CSV (with BOM, so Excel renders accents correctly) where the
// columns are the campaign fields plus useful metadata.
export function buildSubmissionsCsv(
  fields: FieldDef[],
  rows: CsvSubmissionRow[],
  opts: { delimiter?: string; includeDeleted?: boolean } = {}
): string {
  const delimiter = opts.delimiter ?? ',';
  const header = ['ID', 'Stato', 'Area', 'Inserito da', 'Creato il', 'Aggiornato il'];
  for (const f of fields) header.push(f.label);
  if (opts.includeDeleted) header.push('Eliminato il');

  const lines: string[] = [header.map((h) => csvEscape(h, delimiter)).join(delimiter)];

  for (const row of rows) {
    const cells: unknown[] = [
      row.id,
      row.status,
      row.area,
      row.submittedByName,
      row.createdAt,
      row.updatedAt,
    ];
    for (const f of fields) cells.push(row.data?.[f.key]);
    if (opts.includeDeleted) cells.push(row.deletedAt ?? '');
    lines.push(cells.map((c) => csvEscape(c, delimiter)).join(delimiter));
  }

  return '﻿' + lines.join('\r\n');
}
