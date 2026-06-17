import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import {
  campaigns,
  campaignFields,
  campaignCollaborators,
  campaignSubmissions,
  campaignAuditLog,
  users,
} from '../../db/schema/index.js';
import { and, eq, isNull, isNotNull, desc, sql, ilike, or } from 'drizzle-orm';
import {
  slugify,
  generatePublicToken,
  isValidFieldKey,
  validateSubmissionData,
  resolveCampaignRole,
  can,
  buildSubmissionsCsv,
  type CampaignRole,
  type FieldDef,
  type CampaignCapability,
} from '../../services/campaign.service.js';

type AuthRequest = FastifyRequest & { user: { id: string } };
type Db = FastifyInstance['db'];

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type CampaignRow = typeof campaigns.$inferSelect;

// Load a campaign and the requesting user's effective role on it.
async function getAccess(
  db: Db,
  campaignId: string,
  userId: string
): Promise<{ campaign: CampaignRow; role: CampaignRole | null } | null> {
  const [campaign] = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, campaignId));
  if (!campaign) return null;

  const [u] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, userId));
  const isPlatformAdmin = u?.role === 'admin';

  let collaboratorRole: CampaignRole | null = null;
  if (!isPlatformAdmin && campaign.ownerId !== userId) {
    const [c] = await db
      .select({ role: campaignCollaborators.role })
      .from(campaignCollaborators)
      .where(
        and(
          eq(campaignCollaborators.campaignId, campaignId),
          eq(campaignCollaborators.userId, userId)
        )
      );
    collaboratorRole = (c?.role as CampaignRole) ?? null;
  }

  const role = resolveCampaignRole({
    isPlatformAdmin,
    isOwner: campaign.ownerId === userId,
    collaboratorRole,
  });
  return { campaign, role };
}

async function getFieldDefs(db: Db, campaignId: string): Promise<FieldDef[]> {
  const rows = await db
    .select()
    .from(campaignFields)
    .where(eq(campaignFields.campaignId, campaignId))
    .orderBy(campaignFields.position, campaignFields.createdAt);
  return rows.map((f) => ({
    key: f.key,
    label: f.label,
    type: f.type,
    required: f.required,
    options: f.options ?? null,
  }));
}

async function writeAudit(
  db: Db,
  entry: {
    campaignId: string;
    submissionId?: string | null;
    actorId: string | null;
    action: typeof campaignAuditLog.$inferInsert.action;
    entity: string;
    snapshot?: Record<string, unknown> | null;
    note?: string | null;
  }
): Promise<void> {
  await db.insert(campaignAuditLog).values({
    campaignId: entry.campaignId,
    submissionId: entry.submissionId ?? null,
    actorId: entry.actorId,
    action: entry.action,
    entity: entry.entity,
    snapshot: entry.snapshot ?? null,
    note: entry.note ?? null,
  });
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function serializeCampaign(c: CampaignRow, role: CampaignRole | null) {
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    description: c.description ?? null,
    status: c.status,
    clientName: c.clientName ?? null,
    startsAt: iso(c.startsAt),
    endsAt: iso(c.endsAt),
    ownerId: c.ownerId,
    allowPublicSubmissions: c.allowPublicSubmissions,
    publicToken: c.publicToken ?? null,
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
    deletedAt: iso(c.deletedAt),
    role,
  };
}

function serializeField(f: typeof campaignFields.$inferSelect) {
  return {
    id: f.id,
    key: f.key,
    label: f.label,
    type: f.type,
    required: f.required,
    options: f.options ?? null,
    placeholder: f.placeholder ?? null,
    helpText: f.helpText ?? null,
    section: f.section ?? null,
    position: f.position,
  };
}

function serializeSubmission(s: typeof campaignSubmissions.$inferSelect) {
  return {
    id: s.id,
    campaignId: s.campaignId,
    status: s.status,
    data: s.data,
    area: s.area ?? null,
    submittedById: s.submittedById ?? null,
    submittedByName: s.submittedByName ?? null,
    createdAt: iso(s.createdAt),
    updatedAt: iso(s.updatedAt),
    deletedAt: iso(s.deletedAt),
    deletedById: s.deletedById ?? null,
  };
}

// ---------------------------------------------------------------------------

const FieldInput = Type.Object({
  key: Type.String({ minLength: 1, maxLength: 64 }),
  label: Type.String({ minLength: 1, maxLength: 200 }),
  type: Type.Optional(
    Type.Union([
      Type.Literal('text'),
      Type.Literal('textarea'),
      Type.Literal('number'),
      Type.Literal('date'),
      Type.Literal('select'),
      Type.Literal('multiselect'),
      Type.Literal('boolean'),
      Type.Literal('email'),
      Type.Literal('phone'),
    ])
  ),
  required: Type.Optional(Type.Boolean()),
  options: Type.Optional(Type.Array(Type.String({ maxLength: 200 }))),
  placeholder: Type.Optional(Type.String({ maxLength: 200 })),
  helpText: Type.Optional(Type.String({ maxLength: 500 })),
  section: Type.Optional(Type.String({ maxLength: 100 })),
  position: Type.Optional(Type.Integer({ minimum: 0 })),
});

const StatusLiteral = Type.Union([
  Type.Literal('draft'),
  Type.Literal('open'),
  Type.Literal('closed'),
  Type.Literal('archived'),
]);

export default async function campaignRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  // Generate a slug unique across campaigns.
  async function uniqueSlug(db: Db, name: string): Promise<string> {
    const base = slugify(name);
    let candidate = base;
    for (let i = 0; i < 50; i++) {
      const [existing] = await db
        .select({ id: campaigns.id })
        .from(campaigns)
        .where(eq(campaigns.slug, candidate));
      if (!existing) return candidate;
      candidate = `${base}-${i + 2}`;
    }
    return `${base}-${Date.now()}`;
  }

  // Resolve access or short-circuit with the right HTTP error.
  async function requireCapability(
    request: FastifyRequest,
    reply: FastifyReply,
    campaignId: string,
    capability: CampaignCapability
  ): Promise<{ campaign: CampaignRow; role: CampaignRole } | null> {
    const userId = (request as AuthRequest).user.id;
    const access = await getAccess(app.db, campaignId, userId);
    if (!access) {
      reply.code(404).send({ error: 'Campaign not found' });
      return null;
    }
    if (!access.role || !can(access.role, capability)) {
      reply.code(403).send({ error: 'Forbidden' });
      return null;
    }
    return { campaign: access.campaign, role: access.role };
  }

  // -------------------------------------------------------------------------
  // Campaigns
  // -------------------------------------------------------------------------

  // POST /campaigns — create a campaign (platform admins only)
  app.post(
    '/campaigns',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 150 }),
          description: Type.Optional(Type.String({ maxLength: 4096 })),
          clientName: Type.Optional(Type.String({ maxLength: 150 })),
          status: Type.Optional(StatusLiteral),
          startsAt: Type.Optional(Type.String()),
          endsAt: Type.Optional(Type.String()),
          allowPublicSubmissions: Type.Optional(Type.Boolean()),
          fields: Type.Optional(Type.Array(FieldInput)),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const [u] = await this.db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, userId));
      if (u?.role !== 'admin') {
        return reply.code(403).send({ error: 'Only administrators can create campaigns' });
      }

      const body = request.body as {
        name: string;
        description?: string;
        clientName?: string;
        status?: 'draft' | 'open' | 'closed' | 'archived';
        startsAt?: string;
        endsAt?: string;
        allowPublicSubmissions?: boolean;
        fields?: Array<typeof FieldInput.static>;
      };

      // Validate field keys up front.
      const keys = new Set<string>();
      for (const f of body.fields ?? []) {
        if (!isValidFieldKey(f.key)) {
          return reply.code(400).send({
            error: `Invalid field key "${f.key}": use lowercase letters, digits and underscore, starting with a letter`,
          });
        }
        if (keys.has(f.key)) {
          return reply.code(400).send({ error: `Duplicate field key "${f.key}"` });
        }
        keys.add(f.key);
      }

      const slug = await uniqueSlug(this.db, body.name);
      const allowPublic = body.allowPublicSubmissions ?? false;

      const [campaign] = await this.db
        .insert(campaigns)
        .values({
          name: body.name,
          slug,
          description: body.description ?? null,
          clientName: body.clientName ?? null,
          status: body.status ?? 'draft',
          startsAt: body.startsAt ? new Date(body.startsAt) : null,
          endsAt: body.endsAt ? new Date(body.endsAt) : null,
          ownerId: userId,
          allowPublicSubmissions: allowPublic,
          publicToken: allowPublic ? generatePublicToken() : null,
        })
        .returning();

      await this.db.insert(campaignCollaborators).values({
        campaignId: campaign.id,
        userId,
        role: 'owner',
        addedById: userId,
      });

      if (body.fields?.length) {
        await this.db.insert(campaignFields).values(
          body.fields.map((f, i) => ({
            campaignId: campaign.id,
            key: f.key,
            label: f.label,
            type: f.type ?? 'text',
            required: f.required ?? false,
            options: f.options ?? null,
            placeholder: f.placeholder ?? null,
            helpText: f.helpText ?? null,
            section: f.section ?? null,
            position: f.position ?? i,
          }))
        );
      }

      await writeAudit(this.db, {
        campaignId: campaign.id,
        actorId: userId,
        action: 'create',
        entity: 'campaign',
        snapshot: { name: campaign.name, slug: campaign.slug },
      });

      const fields = await getFieldDefsFull(this.db, campaign.id);
      return reply.code(201).send({
        ...serializeCampaign(campaign, 'owner'),
        fields,
      });
    }.bind(fastify)
  );

  // helper that returns full field rows (used in detail responses)
  async function getFieldDefsFull(db: Db, campaignId: string) {
    const rows = await db
      .select()
      .from(campaignFields)
      .where(eq(campaignFields.campaignId, campaignId))
      .orderBy(campaignFields.position, campaignFields.createdAt);
    return rows.map(serializeField);
  }

  // GET /campaigns — list campaigns visible to the user
  app.get(
    '/campaigns',
    {
      preHandler: [fastify.authenticate],
      schema: {
        querystring: Type.Object({
          includeDeleted: Type.Optional(Type.Boolean()),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { includeDeleted } = request.query as { includeDeleted?: boolean };

      const [u] = await this.db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, userId));
      const isAdmin = u?.role === 'admin';

      const notDeleted = isNull(campaigns.deletedAt);

      let rows: Array<{ campaign: CampaignRow; role: CampaignRole }>;
      if (isAdmin) {
        const list = await this.db
          .select()
          .from(campaigns)
          .where(includeDeleted ? undefined : notDeleted)
          .orderBy(desc(campaigns.createdAt));
        rows = list.map((c) => ({ campaign: c, role: 'owner' as CampaignRole }));
      } else {
        const list = await this.db
          .select({
            campaign: campaigns,
            collabRole: campaignCollaborators.role,
          })
          .from(campaigns)
          .leftJoin(
            campaignCollaborators,
            and(
              eq(campaignCollaborators.campaignId, campaigns.id),
              eq(campaignCollaborators.userId, userId)
            )
          )
          .where(
            and(
              includeDeleted ? undefined : notDeleted,
              or(
                eq(campaigns.ownerId, userId),
                isNotNull(campaignCollaborators.userId)
              )
            )
          )
          .orderBy(desc(campaigns.createdAt));
        rows = list.map((r) => ({
          campaign: r.campaign,
          role: (r.campaign.ownerId === userId
            ? 'owner'
            : (r.collabRole as CampaignRole)) as CampaignRole,
        }));
      }

      if (rows.length === 0) return reply.send([]);

      // Active submission counts per campaign.
      const counts = await this.db
        .select({
          campaignId: campaignSubmissions.campaignId,
          count: sql<number>`count(*)::int`,
        })
        .from(campaignSubmissions)
        .where(isNull(campaignSubmissions.deletedAt))
        .groupBy(campaignSubmissions.campaignId);
      const countMap = new Map(counts.map((c) => [c.campaignId, c.count]));

      return reply.send(
        rows.map(({ campaign, role }) => ({
          ...serializeCampaign(campaign, role),
          submissionCount: countMap.get(campaign.id) ?? 0,
        }))
      );
    }.bind(fastify)
  );

  // GET /campaigns/:id — detail with fields + collaborators
  app.get(
    '/campaigns/:id',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'view');
      if (!ctx) return;

      const fields = await getFieldDefsFull(this.db, id);
      const collaborators = await this.db
        .select({
          userId: campaignCollaborators.userId,
          role: campaignCollaborators.role,
          addedAt: campaignCollaborators.addedAt,
          email: users.email,
          displayName: users.displayName,
        })
        .from(campaignCollaborators)
        .innerJoin(users, eq(users.id, campaignCollaborators.userId))
        .where(eq(campaignCollaborators.campaignId, id));

      const [{ count } = { count: 0 }] = await this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(campaignSubmissions)
        .where(
          and(
            eq(campaignSubmissions.campaignId, id),
            isNull(campaignSubmissions.deletedAt)
          )
        );

      return reply.send({
        ...serializeCampaign(ctx.campaign, ctx.role),
        submissionCount: count,
        fields,
        collaborators: collaborators.map((c) => ({
          userId: c.userId,
          role: c.role,
          email: c.email,
          displayName: c.displayName ?? null,
          addedAt: iso(c.addedAt),
        })),
      });
    }.bind(fastify)
  );

  // PATCH /campaigns/:id — update settings (manage)
  app.patch(
    '/campaigns/:id',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        body: Type.Object({
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 150 })),
          description: Type.Optional(Type.Union([Type.String({ maxLength: 4096 }), Type.Null()])),
          clientName: Type.Optional(Type.Union([Type.String({ maxLength: 150 }), Type.Null()])),
          status: Type.Optional(StatusLiteral),
          startsAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          endsAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          allowPublicSubmissions: Type.Optional(Type.Boolean()),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;
      const body = request.body as Record<string, unknown>;

      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (body.name !== undefined) updates.name = body.name;
      if (body.description !== undefined) updates.description = body.description;
      if (body.clientName !== undefined) updates.clientName = body.clientName;
      if (body.status !== undefined) updates.status = body.status;
      if (body.startsAt !== undefined)
        updates.startsAt = body.startsAt ? new Date(body.startsAt as string) : null;
      if (body.endsAt !== undefined)
        updates.endsAt = body.endsAt ? new Date(body.endsAt as string) : null;
      if (body.allowPublicSubmissions !== undefined) {
        updates.allowPublicSubmissions = body.allowPublicSubmissions;
        // Mint a token the first time public submissions are enabled.
        if (body.allowPublicSubmissions && !ctx.campaign.publicToken) {
          updates.publicToken = generatePublicToken();
        }
      }

      const [updated] = await this.db
        .update(campaigns)
        .set(updates)
        .where(eq(campaigns.id, id))
        .returning();

      await writeAudit(this.db, {
        campaignId: id,
        actorId: userId,
        action: 'update',
        entity: 'campaign',
        snapshot: updates,
      });

      return reply.send(serializeCampaign(updated, ctx.role));
    }.bind(fastify)
  );

  // DELETE /campaigns/:id — soft delete (manage)
  app.delete(
    '/campaigns/:id',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;

      await this.db
        .update(campaigns)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(campaigns.id, id));

      await writeAudit(this.db, {
        campaignId: id,
        actorId: userId,
        action: 'delete',
        entity: 'campaign',
        snapshot: serializeCampaign(ctx.campaign, ctx.role),
      });

      return reply.send({ success: true });
    }.bind(fastify)
  );

  // POST /campaigns/:id/restore — undo a soft delete (manage)
  app.post(
    '/campaigns/:id/restore',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;

      const [updated] = await this.db
        .update(campaigns)
        .set({ deletedAt: null, updatedAt: new Date() })
        .where(eq(campaigns.id, id))
        .returning();

      await writeAudit(this.db, {
        campaignId: id,
        actorId: userId,
        action: 'restore',
        entity: 'campaign',
      });

      return reply.send(serializeCampaign(updated, ctx.role));
    }.bind(fastify)
  );

  // -------------------------------------------------------------------------
  // Fields (form builder)
  // -------------------------------------------------------------------------

  // POST /campaigns/:id/fields — add a field (manage)
  app.post(
    '/campaigns/:id/fields',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        body: FieldInput,
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;
      const f = request.body as typeof FieldInput.static;

      if (!isValidFieldKey(f.key)) {
        return reply.code(400).send({ error: `Invalid field key "${f.key}"` });
      }
      const [dup] = await this.db
        .select({ id: campaignFields.id })
        .from(campaignFields)
        .where(and(eq(campaignFields.campaignId, id), eq(campaignFields.key, f.key)));
      if (dup) return reply.code(409).send({ error: `Field key "${f.key}" already exists` });

      const [field] = await this.db
        .insert(campaignFields)
        .values({
          campaignId: id,
          key: f.key,
          label: f.label,
          type: f.type ?? 'text',
          required: f.required ?? false,
          options: f.options ?? null,
          placeholder: f.placeholder ?? null,
          helpText: f.helpText ?? null,
          section: f.section ?? null,
          position: f.position ?? 0,
        })
        .returning();

      await writeAudit(this.db, {
        campaignId: id,
        actorId: userId,
        action: 'create',
        entity: 'field',
        snapshot: serializeField(field),
      });

      return reply.code(201).send(serializeField(field));
    }.bind(fastify)
  );

  // PATCH /campaigns/:id/fields/:fieldId — update a field (manage)
  app.patch(
    '/campaigns/:id/fields/:fieldId',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String(), fieldId: Type.String() }),
        body: Type.Object({
          label: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          type: Type.Optional(FieldInput.properties.type),
          required: Type.Optional(Type.Boolean()),
          options: Type.Optional(Type.Union([Type.Array(Type.String({ maxLength: 200 })), Type.Null()])),
          placeholder: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])),
          helpText: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
          section: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
          position: Type.Optional(Type.Integer({ minimum: 0 })),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, fieldId } = request.params as { id: string; fieldId: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;
      const body = request.body as Record<string, unknown>;

      const updates: Record<string, unknown> = {};
      for (const k of ['label', 'type', 'required', 'options', 'placeholder', 'helpText', 'section', 'position']) {
        if (body[k] !== undefined) updates[k] = body[k];
      }
      if (Object.keys(updates).length === 0) {
        return reply.code(400).send({ error: 'No updates provided' });
      }

      const [field] = await this.db
        .update(campaignFields)
        .set(updates)
        .where(and(eq(campaignFields.id, fieldId), eq(campaignFields.campaignId, id)))
        .returning();
      if (!field) return reply.code(404).send({ error: 'Field not found' });

      await writeAudit(this.db, {
        campaignId: id,
        actorId: userId,
        action: 'update',
        entity: 'field',
        snapshot: serializeField(field),
      });

      return reply.send(serializeField(field));
    }.bind(fastify)
  );

  // DELETE /campaigns/:id/fields/:fieldId — remove a field (manage)
  app.delete(
    '/campaigns/:id/fields/:fieldId',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String(), fieldId: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, fieldId } = request.params as { id: string; fieldId: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;

      const [field] = await this.db
        .delete(campaignFields)
        .where(and(eq(campaignFields.id, fieldId), eq(campaignFields.campaignId, id)))
        .returning();
      if (!field) return reply.code(404).send({ error: 'Field not found' });

      await writeAudit(this.db, {
        campaignId: id,
        actorId: userId,
        action: 'delete',
        entity: 'field',
        snapshot: serializeField(field),
      });

      return reply.send({ success: true });
    }.bind(fastify)
  );

  // -------------------------------------------------------------------------
  // Collaborators
  // -------------------------------------------------------------------------

  // GET /campaigns/:id/collaborators
  app.get(
    '/campaigns/:id/collaborators',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'view');
      if (!ctx) return;

      const rows = await this.db
        .select({
          userId: campaignCollaborators.userId,
          role: campaignCollaborators.role,
          addedAt: campaignCollaborators.addedAt,
          email: users.email,
          displayName: users.displayName,
        })
        .from(campaignCollaborators)
        .innerJoin(users, eq(users.id, campaignCollaborators.userId))
        .where(eq(campaignCollaborators.campaignId, id));

      return reply.send(
        rows.map((c) => ({
          userId: c.userId,
          role: c.role,
          email: c.email,
          displayName: c.displayName ?? null,
          addedAt: iso(c.addedAt),
        }))
      );
    }.bind(fastify)
  );

  // POST /campaigns/:id/collaborators — grant access by email (manage)
  app.post(
    '/campaigns/:id/collaborators',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        body: Type.Object({
          email: Type.String({ format: 'email' }),
          role: Type.Union([
            Type.Literal('supervisor'),
            Type.Literal('contributor'),
            Type.Literal('viewer'),
          ]),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const actorId = (request as AuthRequest).user.id;
      const { email, role } = request.body as {
        email: string;
        role: 'supervisor' | 'contributor' | 'viewer';
      };

      const [target] = await this.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email.toLowerCase()));
      if (!target) {
        return reply.code(404).send({ error: 'No user found with that email' });
      }
      if (target.id === ctx.campaign.ownerId) {
        return reply.code(409).send({ error: 'User is the campaign owner' });
      }

      await this.db
        .insert(campaignCollaborators)
        .values({ campaignId: id, userId: target.id, role, addedById: actorId })
        .onConflictDoUpdate({
          target: [campaignCollaborators.campaignId, campaignCollaborators.userId],
          set: { role },
        });

      await writeAudit(this.db, {
        campaignId: id,
        actorId,
        action: 'update',
        entity: 'collaborator',
        snapshot: { userId: target.id, role },
      });

      return reply.code(201).send({ userId: target.id, role });
    }.bind(fastify)
  );

  // PATCH /campaigns/:id/collaborators/:userId — change role (manage)
  app.patch(
    '/campaigns/:id/collaborators/:collaboratorId',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String(), collaboratorId: Type.String() }),
        body: Type.Object({
          role: Type.Union([
            Type.Literal('supervisor'),
            Type.Literal('contributor'),
            Type.Literal('viewer'),
          ]),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, collaboratorId } = request.params as { id: string; collaboratorId: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const actorId = (request as AuthRequest).user.id;
      const { role } = request.body as { role: 'supervisor' | 'contributor' | 'viewer' };

      const [updated] = await this.db
        .update(campaignCollaborators)
        .set({ role })
        .where(
          and(
            eq(campaignCollaborators.campaignId, id),
            eq(campaignCollaborators.userId, collaboratorId)
          )
        )
        .returning();
      if (!updated) return reply.code(404).send({ error: 'Collaborator not found' });

      await writeAudit(this.db, {
        campaignId: id,
        actorId,
        action: 'update',
        entity: 'collaborator',
        snapshot: { userId: collaboratorId, role },
      });

      return reply.send({ userId: collaboratorId, role });
    }.bind(fastify)
  );

  // DELETE /campaigns/:id/collaborators/:userId — revoke access (manage)
  app.delete(
    '/campaigns/:id/collaborators/:collaboratorId',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String(), collaboratorId: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, collaboratorId } = request.params as { id: string; collaboratorId: string };
      const ctx = await requireCapability(request, reply, id, 'manage');
      if (!ctx) return;
      const actorId = (request as AuthRequest).user.id;

      if (collaboratorId === ctx.campaign.ownerId) {
        return reply.code(409).send({ error: 'Cannot remove the campaign owner' });
      }

      await this.db
        .delete(campaignCollaborators)
        .where(
          and(
            eq(campaignCollaborators.campaignId, id),
            eq(campaignCollaborators.userId, collaboratorId)
          )
        );

      await writeAudit(this.db, {
        campaignId: id,
        actorId,
        action: 'delete',
        entity: 'collaborator',
        snapshot: { userId: collaboratorId },
      });

      return reply.send({ success: true });
    }.bind(fastify)
  );

  // -------------------------------------------------------------------------
  // Submissions
  // -------------------------------------------------------------------------

  // POST /campaigns/:id/submissions — create a submission (submit)
  app.post(
    '/campaigns/:id/submissions',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        body: Type.Object({
          data: Type.Record(Type.String(), Type.Any()),
          area: Type.Optional(Type.String({ maxLength: 100 })),
          status: Type.Optional(
            Type.Union([Type.Literal('draft'), Type.Literal('submitted')])
          ),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'submit');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;
      const body = request.body as {
        data: Record<string, unknown>;
        area?: string;
        status?: 'draft' | 'submitted';
      };

      const fields = await getFieldDefs(this.db, id);
      const result = validateSubmissionData(fields, body.data ?? {});
      if (!result.valid) {
        return reply.code(400).send({ error: 'Validation failed', fields: result.errors });
      }

      const [u] = await this.db
        .select({ displayName: users.displayName, email: users.email })
        .from(users)
        .where(eq(users.id, userId));

      const [submission] = await this.db
        .insert(campaignSubmissions)
        .values({
          campaignId: id,
          status: body.status ?? 'submitted',
          data: result.data,
          area: body.area ?? null,
          submittedById: userId,
          submittedByName: u?.displayName || u?.email || null,
        })
        .returning();

      await writeAudit(this.db, {
        campaignId: id,
        submissionId: submission.id,
        actorId: userId,
        action: 'create',
        entity: 'submission',
        snapshot: serializeSubmission(submission),
      });

      return reply.code(201).send(serializeSubmission(submission));
    }.bind(fastify)
  );

  // GET /campaigns/:id/submissions — list (view)
  app.get(
    '/campaigns/:id/submissions',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        querystring: Type.Object({
          status: Type.Optional(
            Type.Union([
              Type.Literal('draft'),
              Type.Literal('submitted'),
              Type.Literal('approved'),
              Type.Literal('rejected'),
            ])
          ),
          area: Type.Optional(Type.String()),
          q: Type.Optional(Type.String()),
          includeDeleted: Type.Optional(Type.Boolean()),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
          offset: Type.Optional(Type.Integer({ minimum: 0 })),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'view');
      if (!ctx) return;
      const query = request.query as {
        status?: string;
        area?: string;
        q?: string;
        includeDeleted?: boolean;
        limit?: number;
        offset?: number;
      };

      // Only roles that can delete may view soft-deleted rows.
      const includeDeleted = query.includeDeleted && can(ctx.role, 'delete');

      const conditions = [eq(campaignSubmissions.campaignId, id)];
      if (!includeDeleted) conditions.push(isNull(campaignSubmissions.deletedAt));
      if (query.status) conditions.push(eq(campaignSubmissions.status, query.status as any));
      if (query.area) conditions.push(eq(campaignSubmissions.area, query.area));
      if (query.q) {
        conditions.push(
          sql`${campaignSubmissions.data}::text ILIKE ${'%' + query.q + '%'}`
        );
      }

      const where = and(...conditions);
      const limit = query.limit ?? 100;
      const offset = query.offset ?? 0;

      const [{ total } = { total: 0 }] = await this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(campaignSubmissions)
        .where(where);

      const rows = await this.db
        .select()
        .from(campaignSubmissions)
        .where(where)
        .orderBy(desc(campaignSubmissions.createdAt))
        .limit(limit)
        .offset(offset);

      return reply.send({
        total,
        limit,
        offset,
        submissions: rows.map(serializeSubmission),
      });
    }.bind(fastify)
  );

  // GET /campaigns/:id/submissions/:sid — detail (view)
  app.get(
    '/campaigns/:id/submissions/:sid',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String(), sid: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, sid } = request.params as { id: string; sid: string };
      const ctx = await requireCapability(request, reply, id, 'view');
      if (!ctx) return;

      const [submission] = await this.db
        .select()
        .from(campaignSubmissions)
        .where(and(eq(campaignSubmissions.id, sid), eq(campaignSubmissions.campaignId, id)));
      if (!submission) return reply.code(404).send({ error: 'Submission not found' });

      return reply.send(serializeSubmission(submission));
    }.bind(fastify)
  );

  // PATCH /campaigns/:id/submissions/:sid — edit (editOwn / editAny)
  app.patch(
    '/campaigns/:id/submissions/:sid',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String(), sid: Type.String() }),
        body: Type.Object({
          data: Type.Optional(Type.Record(Type.String(), Type.Any())),
          area: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, sid } = request.params as { id: string; sid: string };
      const ctx = await requireCapability(request, reply, id, 'editOwn');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;
      const body = request.body as {
        data?: Record<string, unknown>;
        area?: string | null;
      };

      const [submission] = await this.db
        .select()
        .from(campaignSubmissions)
        .where(and(eq(campaignSubmissions.id, sid), eq(campaignSubmissions.campaignId, id)));
      if (!submission) return reply.code(404).send({ error: 'Submission not found' });
      if (submission.deletedAt) {
        return reply.code(409).send({ error: 'Cannot edit a deleted submission; restore it first' });
      }

      // Contributors may only edit their own rows.
      const isOwnRow = submission.submittedById === userId;
      if (!can(ctx.role, 'editAny') && !isOwnRow) {
        return reply.code(403).send({ error: 'You can only edit your own submissions' });
      }

      const before = serializeSubmission(submission);
      const updates: Record<string, unknown> = { updatedAt: new Date() };

      if (body.data !== undefined) {
        const fields = await getFieldDefs(this.db, id);
        // Merge new values onto existing data, then validate the result.
        const merged = { ...(submission.data ?? {}), ...body.data };
        const result = validateSubmissionData(fields, merged);
        if (!result.valid) {
          return reply.code(400).send({ error: 'Validation failed', fields: result.errors });
        }
        updates.data = result.data;
      }
      if (body.area !== undefined) updates.area = body.area;

      const [updated] = await this.db
        .update(campaignSubmissions)
        .set(updates)
        .where(eq(campaignSubmissions.id, sid))
        .returning();

      await writeAudit(this.db, {
        campaignId: id,
        submissionId: sid,
        actorId: userId,
        action: 'update',
        entity: 'submission',
        snapshot: { before, after: serializeSubmission(updated) },
      });

      return reply.send(serializeSubmission(updated));
    }.bind(fastify)
  );

  // POST /campaigns/:id/submissions/:sid/status — change review status
  app.post(
    '/campaigns/:id/submissions/:sid/status',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String(), sid: Type.String() }),
        body: Type.Object({
          status: Type.Union([
            Type.Literal('draft'),
            Type.Literal('submitted'),
            Type.Literal('approved'),
            Type.Literal('rejected'),
          ]),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, sid } = request.params as { id: string; sid: string };
      const ctx = await requireCapability(request, reply, id, 'changeStatus');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;
      const { status } = request.body as { status: string };

      const [updated] = await this.db
        .update(campaignSubmissions)
        .set({ status: status as any, updatedAt: new Date() })
        .where(and(eq(campaignSubmissions.id, sid), eq(campaignSubmissions.campaignId, id)))
        .returning();
      if (!updated) return reply.code(404).send({ error: 'Submission not found' });

      await writeAudit(this.db, {
        campaignId: id,
        submissionId: sid,
        actorId: userId,
        action: 'status_change',
        entity: 'submission',
        snapshot: { status },
      });

      return reply.send(serializeSubmission(updated));
    }.bind(fastify)
  );

  // DELETE /campaigns/:id/submissions/:sid — soft delete (delete)
  app.delete(
    '/campaigns/:id/submissions/:sid',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String(), sid: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, sid } = request.params as { id: string; sid: string };
      const ctx = await requireCapability(request, reply, id, 'delete');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;

      const [submission] = await this.db
        .select()
        .from(campaignSubmissions)
        .where(and(eq(campaignSubmissions.id, sid), eq(campaignSubmissions.campaignId, id)));
      if (!submission) return reply.code(404).send({ error: 'Submission not found' });
      if (submission.deletedAt) return reply.send({ success: true });

      await this.db
        .update(campaignSubmissions)
        .set({ deletedAt: new Date(), deletedById: userId, updatedAt: new Date() })
        .where(eq(campaignSubmissions.id, sid));

      await writeAudit(this.db, {
        campaignId: id,
        submissionId: sid,
        actorId: userId,
        action: 'delete',
        entity: 'submission',
        // Full snapshot so the row is recoverable even if later purged.
        snapshot: serializeSubmission(submission),
      });

      return reply.send({ success: true });
    }.bind(fastify)
  );

  // POST /campaigns/:id/submissions/:sid/restore — undo soft delete (restore)
  app.post(
    '/campaigns/:id/submissions/:sid/restore',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String(), sid: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, sid } = request.params as { id: string; sid: string };
      const ctx = await requireCapability(request, reply, id, 'restore');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;

      const [updated] = await this.db
        .update(campaignSubmissions)
        .set({ deletedAt: null, deletedById: null, updatedAt: new Date() })
        .where(and(eq(campaignSubmissions.id, sid), eq(campaignSubmissions.campaignId, id)))
        .returning();
      if (!updated) return reply.code(404).send({ error: 'Submission not found' });

      await writeAudit(this.db, {
        campaignId: id,
        submissionId: sid,
        actorId: userId,
        action: 'restore',
        entity: 'submission',
      });

      return reply.send(serializeSubmission(updated));
    }.bind(fastify)
  );

  // DELETE /campaigns/:id/submissions/:sid/purge — permanent delete (purge)
  app.delete(
    '/campaigns/:id/submissions/:sid/purge',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String(), sid: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id, sid } = request.params as { id: string; sid: string };
      const ctx = await requireCapability(request, reply, id, 'purge');
      if (!ctx) return;
      const userId = (request as AuthRequest).user.id;

      const [submission] = await this.db
        .select()
        .from(campaignSubmissions)
        .where(and(eq(campaignSubmissions.id, sid), eq(campaignSubmissions.campaignId, id)));
      if (!submission) return reply.code(404).send({ error: 'Submission not found' });

      // Record a full snapshot BEFORE destroying the row, so even a purge
      // remains auditable and reconstructable from the log.
      await writeAudit(this.db, {
        campaignId: id,
        submissionId: sid,
        actorId: userId,
        action: 'purge',
        entity: 'submission',
        snapshot: serializeSubmission(submission),
      });

      await this.db.delete(campaignSubmissions).where(eq(campaignSubmissions.id, sid));
      return reply.send({ success: true });
    }.bind(fastify)
  );

  // -------------------------------------------------------------------------
  // Audit log
  // -------------------------------------------------------------------------

  // GET /campaigns/:id/audit — change history (delete capability = supervisor+)
  app.get(
    '/campaigns/:id/audit',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        querystring: Type.Object({
          submissionId: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
          offset: Type.Optional(Type.Integer({ minimum: 0 })),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'delete');
      if (!ctx) return;
      const query = request.query as { submissionId?: string; limit?: number; offset?: number };

      const conditions = [eq(campaignAuditLog.campaignId, id)];
      if (query.submissionId)
        conditions.push(eq(campaignAuditLog.submissionId, query.submissionId));

      const rows = await this.db
        .select()
        .from(campaignAuditLog)
        .where(and(...conditions))
        .orderBy(desc(campaignAuditLog.createdAt))
        .limit(query.limit ?? 100)
        .offset(query.offset ?? 0);

      return reply.send(
        rows.map((r) => ({
          id: r.id,
          submissionId: r.submissionId ?? null,
          actorId: r.actorId ?? null,
          action: r.action,
          entity: r.entity,
          snapshot: r.snapshot ?? null,
          note: r.note ?? null,
          createdAt: iso(r.createdAt),
        }))
      );
    }.bind(fastify)
  );

  // -------------------------------------------------------------------------
  // Export (report for external service companies)
  // -------------------------------------------------------------------------

  // GET /campaigns/:id/export.csv — CSV report (export)
  app.get(
    '/campaigns/:id/export.csv',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        querystring: Type.Object({
          status: Type.Optional(Type.String()),
          area: Type.Optional(Type.String()),
          includeDeleted: Type.Optional(Type.Boolean()),
          delimiter: Type.Optional(Type.String({ maxLength: 1 })),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const { id } = request.params as { id: string };
      const ctx = await requireCapability(request, reply, id, 'export');
      if (!ctx) return;
      const query = request.query as {
        status?: string;
        area?: string;
        includeDeleted?: boolean;
        delimiter?: string;
      };

      const includeDeleted = !!query.includeDeleted && can(ctx.role, 'delete');
      const fields = await getFieldDefs(this.db, id);

      const conditions = [eq(campaignSubmissions.campaignId, id)];
      if (!includeDeleted) conditions.push(isNull(campaignSubmissions.deletedAt));
      if (query.status) conditions.push(eq(campaignSubmissions.status, query.status as any));
      if (query.area) conditions.push(eq(campaignSubmissions.area, query.area));

      const rows = await this.db
        .select()
        .from(campaignSubmissions)
        .where(and(...conditions))
        .orderBy(desc(campaignSubmissions.createdAt));

      const csv = buildSubmissionsCsv(
        fields,
        rows.map((r) => ({
          id: r.id,
          status: r.status,
          area: r.area ?? null,
          submittedByName: r.submittedByName ?? null,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          deletedAt: r.deletedAt,
          data: r.data ?? {},
        })),
        { delimiter: query.delimiter || ',', includeDeleted }
      );

      const filename = `${ctx.campaign.slug}-${new Date().toISOString().slice(0, 10)}.csv`;
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      return reply.send(csv);
    }.bind(fastify)
  );
}
