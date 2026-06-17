import { describe, it, expect } from 'vitest';
import {
  slugify,
  isValidFieldKey,
  generatePublicToken,
  resolveCampaignRole,
  can,
  validateSubmissionData,
  buildSubmissionsCsv,
  type FieldDef,
} from '../../services/campaign.service.js';

// ============================================================
// campaign.service.ts unit tests
// ============================================================

describe('slugify', () => {
  it('lowercases and hyphenates', () => {
    expect(slugify('Vetrofanie Pharma 2CVS26')).toBe('vetrofanie-pharma-2cvs26');
  });

  it('strips accents and punctuation', () => {
    expect(slugify('Città & Provincia!')).toBe('citta-provincia');
  });

  it('falls back to "campaign" when empty', () => {
    expect(slugify('---')).toBe('campaign');
    expect(slugify('')).toBe('campaign');
  });
});

describe('isValidFieldKey', () => {
  it('accepts snake_case keys starting with a letter', () => {
    expect(isValidFieldKey('rag_sociale')).toBe(true);
    expect(isValidFieldKey('n_vetrine')).toBe(true);
  });

  it('rejects invalid keys', () => {
    expect(isValidFieldKey('1abc')).toBe(false);
    expect(isValidFieldKey('Rag Sociale')).toBe(false);
    expect(isValidFieldKey('email-address')).toBe(false);
    expect(isValidFieldKey('')).toBe(false);
  });
});

describe('generatePublicToken', () => {
  it('produces unique url-safe tokens', () => {
    const a = generatePublicToken();
    const b = generatePublicToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('resolveCampaignRole + can (permission matrix)', () => {
  it('treats platform admins and owners as owner', () => {
    expect(
      resolveCampaignRole({ isPlatformAdmin: true, isOwner: false, collaboratorRole: null })
    ).toBe('owner');
    expect(
      resolveCampaignRole({ isPlatformAdmin: false, isOwner: true, collaboratorRole: 'viewer' })
    ).toBe('owner');
  });

  it('falls back to the explicit collaborator role', () => {
    expect(
      resolveCampaignRole({ isPlatformAdmin: false, isOwner: false, collaboratorRole: 'contributor' })
    ).toBe('contributor');
    expect(
      resolveCampaignRole({ isPlatformAdmin: false, isOwner: false, collaboratorRole: null })
    ).toBe(null);
  });

  it('enforces capabilities per role', () => {
    // viewer: read + export only
    expect(can('viewer', 'view')).toBe(true);
    expect(can('viewer', 'export')).toBe(true);
    expect(can('viewer', 'submit')).toBe(false);
    expect(can('viewer', 'delete')).toBe(false);

    // contributor (area manager): can submit and edit own, but not delete
    expect(can('contributor', 'submit')).toBe(true);
    expect(can('contributor', 'editOwn')).toBe(true);
    expect(can('contributor', 'editAny')).toBe(false);
    expect(can('contributor', 'delete')).toBe(false);

    // supervisor: can delete/restore/approve but not manage settings or purge
    expect(can('supervisor', 'delete')).toBe(true);
    expect(can('supervisor', 'restore')).toBe(true);
    expect(can('supervisor', 'changeStatus')).toBe(true);
    expect(can('supervisor', 'manage')).toBe(false);
    expect(can('supervisor', 'purge')).toBe(false);

    // owner: everything
    expect(can('owner', 'manage')).toBe(true);
    expect(can('owner', 'purge')).toBe(true);

    expect(can(null, 'view')).toBe(false);
  });
});

describe('validateSubmissionData', () => {
  const fields: FieldDef[] = [
    { key: 'rag_sociale', label: 'Ragione sociale', type: 'text', required: true },
    { key: 'email', label: 'Email', type: 'email', required: false },
    { key: 'n_vetrine', label: 'N. vetrine', type: 'number', required: false },
    { key: 'attivo', label: 'Attivo', type: 'boolean', required: false },
    {
      key: 'area',
      label: 'Area',
      type: 'select',
      required: false,
      options: ['NORD', 'CENTRO', 'SUD'],
    },
    {
      key: 'materiali',
      label: 'Materiali',
      type: 'multiselect',
      required: false,
      options: ['microforata', 'coprente'],
    },
  ];

  it('reports missing required fields', () => {
    const r = validateSubmissionData(fields, {});
    expect(r.valid).toBe(false);
    expect(r.errors.rag_sociale).toBeDefined();
  });

  it('validates and coerces types', () => {
    const r = validateSubmissionData(fields, {
      rag_sociale: '  Farmacia Galileo  ',
      n_vetrine: '3',
      attivo: 'si',
      area: 'NORD',
      materiali: 'microforata, coprente',
    });
    expect(r.valid).toBe(true);
    expect(r.data.rag_sociale).toBe('Farmacia Galileo');
    expect(r.data.n_vetrine).toBe(3);
    expect(r.data.attivo).toBe(true);
    expect(r.data.materiali).toEqual(['microforata', 'coprente']);
  });

  it('rejects invalid email, number, select and multiselect', () => {
    const r = validateSubmissionData(fields, {
      rag_sociale: 'X',
      email: 'not-an-email',
      n_vetrine: 'abc',
      area: 'OVEST',
      materiali: ['inesistente'],
    });
    expect(r.valid).toBe(false);
    expect(r.errors.email).toBeDefined();
    expect(r.errors.n_vetrine).toBeDefined();
    expect(r.errors.area).toBeDefined();
    expect(r.errors.materiali).toBeDefined();
  });

  it('drops keys not defined as fields', () => {
    const r = validateSubmissionData(fields, { rag_sociale: 'X', hacker: 'drop-me' });
    expect(r.valid).toBe(true);
    expect('hacker' in r.data).toBe(false);
  });
});

describe('buildSubmissionsCsv', () => {
  const fields: FieldDef[] = [
    { key: 'rag_sociale', label: 'Ragione sociale', type: 'text', required: true },
    { key: 'n_vetrine', label: 'N. vetrine', type: 'number', required: false },
  ];

  it('builds a header and one row per submission, BOM-prefixed', () => {
    const csv = buildSubmissionsCsv(fields, [
      {
        id: 'abc',
        status: 'submitted',
        area: 'NORD',
        submittedByName: 'Mario',
        createdAt: '2026-06-17T00:00:00.000Z',
        updatedAt: '2026-06-17T00:00:00.000Z',
        data: { rag_sociale: 'Farmacia Galileo', n_vetrine: 2 },
      },
    ]);
    expect(csv.charCodeAt(0)).toBe(0xfeff); // BOM
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toContain('Ragione sociale');
    expect(lines[0]).toContain('N. vetrine');
    expect(lines[1]).toContain('Farmacia Galileo');
    expect(lines[1]).toContain('2');
  });

  it('escapes values containing the delimiter or quotes', () => {
    const csv = buildSubmissionsCsv(fields, [
      {
        id: 'abc',
        status: 'submitted',
        area: null,
        submittedByName: null,
        createdAt: '2026-06-17T00:00:00.000Z',
        updatedAt: '2026-06-17T00:00:00.000Z',
        data: { rag_sociale: 'Rossi, Bianchi e "C."', n_vetrine: 1 },
      },
    ]);
    expect(csv).toContain('"Rossi, Bianchi e ""C."""');
  });
});
