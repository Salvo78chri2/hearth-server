/**
 * Seed the example "Vetrofanie Pharma" campaign that mirrors the original
 * Excel sheet (VETROFANIE_PHARMA_2CVS26). Demonstrates the form-builder fields
 * and a few sample submissions taken from the spreadsheet.
 *
 * Usage:
 *   DATABASE_URL=... tsx src/db/seed-campaign.ts
 * Optional env:
 *   SEED_ADMIN_EMAIL    (default admin@difar.it)
 *   SEED_ADMIN_PASSWORD (default randomly generated and printed)
 *
 * The script is idempotent: it skips creation if the campaign already exists.
 */
import { createDb } from './index.js';
import { loadConfig } from '../config.js';
import { users, campaigns, campaignFields, campaignCollaborators, campaignSubmissions } from './schema/index.js';
import { eq } from 'drizzle-orm';
import { hashPassword } from '../services/auth.service.js';
import { randomBytes } from 'node:crypto';

const SLUG = 'vetrofanie-pharma-2cvs26';

// Field definitions mirroring the spreadsheet columns.
const FIELDS = [
  { key: 'am', label: 'AM (Area Manager)', type: 'text' as const, required: false, section: 'Anagrafica' },
  { key: 'agente', label: 'Agente di riferimento', type: 'text' as const, required: false, section: 'Anagrafica' },
  { key: 'cod_phc', label: 'Cod. interno PHC', type: 'text' as const, required: false, section: 'Anagrafica' },
  { key: 'rag_sociale', label: 'Ragione sociale farmacia', type: 'text' as const, required: true, section: 'Anagrafica' },
  { key: 'indirizzo', label: 'Indirizzo farmacia', type: 'text' as const, required: false, section: 'Anagrafica' },
  { key: 'piva', label: 'P. IVA', type: 'text' as const, required: false, section: 'Anagrafica' },
  { key: 'citta', label: 'Città', type: 'text' as const, required: false, section: 'Anagrafica' },
  { key: 'prov', label: 'Provincia', type: 'text' as const, required: false, section: 'Anagrafica' },
  { key: 'cap', label: 'CAP', type: 'text' as const, required: false, section: 'Anagrafica' },
  { key: 'ref_farmacia', label: 'Referente farmacia', type: 'text' as const, required: false, section: 'Contatti' },
  { key: 'tel_farmacia', label: 'Telefono farmacia', type: 'phone' as const, required: false, section: 'Contatti' },
  { key: 'n_vetrine', label: 'N. vetrine', type: 'number' as const, required: false, section: 'Vetrofania' },
  { key: 'dimensioni', label: 'Dimensioni', type: 'text' as const, required: false, section: 'Vetrofania' },
  {
    key: 'materiali',
    label: 'Materiali',
    type: 'select' as const,
    required: false,
    options: ['microforata', 'coprente', 'pellicola coprente', 'altro'],
    section: 'Vetrofania',
  },
  { key: 'note_extra', label: 'Note extra', type: 'textarea' as const, required: false, section: 'Vetrofania' },
  { key: 'periodo', label: 'Periodo (dal/al)', type: 'text' as const, required: false, section: 'Pianificazione' },
];

// A handful of real rows from the spreadsheet (Bears With Benefits sheet).
const SAMPLES = [
  {
    area: 'NORD',
    data: {
      am: 'RUO RUI', agente: 'ALESSANDRO BALDINI', rag_sociale: 'Fcia Galileo s.n.c.',
      indirizzo: 'Via Viviani, 2 - Milano', piva: '11632930159', citta: 'Milano', prov: 'MI',
      cap: '20124', n_vetrine: 2, ref_farmacia: 'Dott.ssa Miriam - Valentina',
      tel_farmacia: '02.66982530', periodo: 'Giugno',
    },
  },
  {
    area: 'SUD',
    data: {
      am: 'Valenti', agente: 'Di Giovanni Giusy', rag_sociale: 'Farmacia San Giuseppe srl',
      indirizzo: 'Umberto I, 392', piva: '3500310838', citta: 'Spadafora', prov: 'ME',
      cap: '98048', n_vetrine: 1, dimensioni: 'alt. 280 larg. 1,50', materiali: 'coprente',
      ref_farmacia: 'Dott.ssa Stefania', tel_farmacia: '090.3694788', periodo: 'da giugno a ottobre',
    },
  },
  {
    area: 'SUD',
    data: {
      am: 'Valenti', agente: 'Sipala Michele', rag_sociale: 'Farmacia Fichera',
      indirizzo: 'Corso Gelone 91', piva: '2004270894', citta: 'Siracusa', prov: 'SR',
      cap: '96100', n_vetrine: 1, dimensioni: 'alt 289 larg. 282', materiali: 'microforata',
      ref_farmacia: 'Dott. Fichera Guido', tel_farmacia: '0931.66598', periodo: 'Giugno / Luglio',
    },
  },
];

async function main() {
  const config = await loadConfig();
  const { db, queryClient } = createDb(config.DATABASE_URL);

  try {
    // 1. Ensure an admin user exists.
    const email = (process.env.SEED_ADMIN_EMAIL || 'admin@difar.it').toLowerCase();
    let [admin] = await db.select().from(users).where(eq(users.email, email));
    if (!admin) {
      const password = process.env.SEED_ADMIN_PASSWORD || randomBytes(9).toString('base64url');
      const passwordHash = await hashPassword(password);
      [admin] = await db
        .insert(users)
        .values({ email, passwordHash, displayName: 'Difar Marketing', role: 'admin' })
        .returning();
      console.log(`Created admin user ${email} with password: ${password}`);
    } else if (admin.role !== 'admin') {
      [admin] = await db.update(users).set({ role: 'admin' }).where(eq(users.id, admin.id)).returning();
      console.log(`Promoted existing user ${email} to admin`);
    } else {
      console.log(`Using existing admin user ${email}`);
    }

    // 2. Skip if the campaign already exists.
    const [existing] = await db.select().from(campaigns).where(eq(campaigns.slug, SLUG));
    if (existing) {
      console.log(`Campaign "${SLUG}" already exists (${existing.id}) — nothing to do.`);
      return;
    }

    // 3. Create the campaign.
    const [campaign] = await db
      .insert(campaigns)
      .values({
        name: 'Vetrofanie Pharma 2CVS26',
        slug: SLUG,
        description: 'Raccolta adesioni farmacie per applicazione vetrofanie (campagna 2° semestre 2026).',
        clientName: 'Difar Distribuzione S.r.l.',
        status: 'open',
        ownerId: admin.id,
      })
      .returning();

    await db.insert(campaignCollaborators).values({
      campaignId: campaign.id,
      userId: admin.id,
      role: 'owner',
      addedById: admin.id,
    });

    await db.insert(campaignFields).values(
      FIELDS.map((f, i) => ({
        campaignId: campaign.id,
        key: f.key,
        label: f.label,
        type: f.type,
        required: f.required,
        options: 'options' in f ? (f.options as string[]) : null,
        section: f.section,
        position: i,
      }))
    );

    await db.insert(campaignSubmissions).values(
      SAMPLES.map((s) => ({
        campaignId: campaign.id,
        status: 'submitted' as const,
        data: s.data,
        area: s.area,
        submittedById: admin.id,
        submittedByName: 'Difar Marketing',
      }))
    );

    console.log(`Created campaign "${campaign.name}" (${campaign.id})`);
    console.log(`  ${FIELDS.length} fields, ${SAMPLES.length} sample submissions.`);
  } finally {
    await queryClient.end();
  }
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
