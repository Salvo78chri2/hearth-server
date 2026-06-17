import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import {
  campaigns,
  campaignFields,
  campaignSubmissions,
  campaignAuditLog,
} from '../../db/schema/index.js';
import { eq } from 'drizzle-orm';
import { validateSubmissionData, type FieldDef } from '../../services/campaign.service.js';

// ---------------------------------------------------------------------------
// Public (unauthenticated) form endpoints.
//
// These only work for campaigns that have explicitly opted in via
// allowPublicSubmissions and expose nothing beyond the form definition. This
// is the "Google-Form-like" entry point reachable from the external link
// (e.g. xxxx.difar.it/c/<token>). They are rate-limited more tightly than the
// authenticated API.
// ---------------------------------------------------------------------------

export default async function publicCampaignRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  async function loadOpenCampaign(db: FastifyInstance['db'], token: string) {
    const [campaign] = await db
      .select()
      .from(campaigns)
      .where(eq(campaigns.publicToken, token));
    if (
      !campaign ||
      campaign.deletedAt ||
      !campaign.allowPublicSubmissions ||
      campaign.status === 'closed' ||
      campaign.status === 'archived'
    ) {
      return null;
    }
    return campaign;
  }

  // GET /public/campaigns/:token — fetch the public form definition
  app.get(
    '/campaigns/:token',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: { params: Type.Object({ token: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { token } = request.params as { token: string };
      const campaign = await loadOpenCampaign(this.db, token);
      if (!campaign) return reply.code(404).send({ error: 'Form not found' });

      const fields = await this.db
        .select()
        .from(campaignFields)
        .where(eq(campaignFields.campaignId, campaign.id))
        .orderBy(campaignFields.position, campaignFields.createdAt);

      return reply.send({
        name: campaign.name,
        description: campaign.description ?? null,
        clientName: campaign.clientName ?? null,
        fields: fields.map((f) => ({
          key: f.key,
          label: f.label,
          type: f.type,
          required: f.required,
          options: f.options ?? null,
          placeholder: f.placeholder ?? null,
          helpText: f.helpText ?? null,
          section: f.section ?? null,
          position: f.position,
        })),
      });
    }.bind(fastify)
  );

  // POST /public/campaigns/:token/submissions — anonymous submission
  app.post(
    '/campaigns/:token/submissions',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        params: Type.Object({ token: Type.String() }),
        body: Type.Object({
          data: Type.Record(Type.String(), Type.Any()),
          submittedByName: Type.Optional(Type.String({ maxLength: 150 })),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { token } = request.params as { token: string };
      const body = request.body as {
        data: Record<string, unknown>;
        submittedByName?: string;
      };

      const campaign = await loadOpenCampaign(this.db, token);
      if (!campaign) return reply.code(404).send({ error: 'Form not found' });

      const fieldRows = await this.db
        .select()
        .from(campaignFields)
        .where(eq(campaignFields.campaignId, campaign.id))
        .orderBy(campaignFields.position, campaignFields.createdAt);
      const fields: FieldDef[] = fieldRows.map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        required: f.required,
        options: f.options ?? null,
      }));

      const result = validateSubmissionData(fields, body.data ?? {});
      if (!result.valid) {
        return reply.code(400).send({ error: 'Validation failed', fields: result.errors });
      }

      const [submission] = await this.db
        .insert(campaignSubmissions)
        .values({
          campaignId: campaign.id,
          status: 'submitted',
          data: result.data,
          submittedById: null,
          submittedByName: body.submittedByName?.trim() || 'Pubblico',
        })
        .returning();

      await this.db.insert(campaignAuditLog).values({
        campaignId: campaign.id,
        submissionId: submission.id,
        actorId: null,
        action: 'create',
        entity: 'submission',
        snapshot: { data: result.data },
        note: 'public submission',
      });

      return reply.code(201).send({ success: true, id: submission.id });
    }.bind(fastify)
  );
}
