import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { channels, categories, serverMembers } from '../../db/schema/index.js';
import { eq, and, asc } from 'drizzle-orm';

type AuthRequest = FastifyRequest & { user: { id: string } };

async function requireMembership(
  db: FastifyInstance['db'],
  serverId: string,
  userId: string,
  requireAdmin = false
) {
  const [m] = await db
    .select({ role: serverMembers.role })
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));

  if (!m) return null;
  if (requireAdmin && m.role === 'member') return null;
  return m.role;
}

const CategoryResponse = Type.Object({
  id: Type.String(),
  serverId: Type.String(),
  name: Type.String(),
  position: Type.Number(),
});

const ChannelResponse = Type.Object({
  id: Type.String(),
  serverId: Type.String(),
  categoryId: Type.Union([Type.String(), Type.Null()]),
  name: Type.String(),
  type: Type.String(),
  position: Type.Number(),
  topic: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
});

export default async function channelRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  // GET /servers/:serverId/channels — list channels + categories
  app.get('/servers/:serverId/channels', {
    preHandler: [fastify.authenticate],
    schema: {
      params: Type.Object({ serverId: Type.String() }),
      response: {
        200: Type.Object({
          categories: Type.Array(CategoryResponse),
          channels: Type.Array(ChannelResponse),
        }),
      },
    },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const { serverId } = request.params as { serverId: string };
    const userId = (request as AuthRequest).user.id;

    const role = await requireMembership(this.db, serverId, userId);
    if (!role) return reply.code(403).send({ error: 'Not a member' });

    const [cats, chans] = await Promise.all([
      this.db.select().from(categories).where(eq(categories.serverId, serverId)).orderBy(asc(categories.position)),
      this.db.select().from(channels).where(eq(channels.serverId, serverId)).orderBy(asc(channels.position)),
    ]);

    return reply.send({
      categories: cats.map(c => ({ ...c })),
      channels: chans.map(c => ({
        ...c,
        categoryId: c.categoryId ?? null,
        topic: c.topic ?? null,
        createdAt: c.createdAt.toISOString(),
      })),
    });
  }.bind(fastify));

  // POST /servers/:serverId/channels
  app.post('/servers/:serverId/channels', {
    preHandler: [fastify.authenticate],
    schema: {
      params: Type.Object({ serverId: Type.String() }),
      body: Type.Object({
        name: Type.String({ minLength: 1, maxLength: 100 }),
        type: Type.Union([Type.Literal('text'), Type.Literal('voice')]),
        categoryId: Type.Optional(Type.String()),
      }),
      response: { 201: ChannelResponse },
    },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const { serverId } = request.params as { serverId: string };
    const userId = (request as AuthRequest).user.id;
    const body = request.body as { name: string; type: 'text' | 'voice'; categoryId?: string };

    const role = await requireMembership(this.db, serverId, userId, true);
    if (!role) return reply.code(403).send({ error: 'Forbidden' });

    const [channel] = await this.db.insert(channels).values({
      serverId,
      categoryId: body.categoryId ?? null,
      name: body.name.toLowerCase().replace(/\s+/g, '-'),
      type: body.type,
      position: 0,
    }).returning();

    return reply.code(201).send({
      ...channel,
      categoryId: channel.categoryId ?? null,
      topic: channel.topic ?? null,
      createdAt: channel.createdAt.toISOString(),
    });
  }.bind(fastify));

  // PATCH /servers/:serverId/channels/:channelId
  app.patch('/servers/:serverId/channels/:channelId', {
    preHandler: [fastify.authenticate],
    schema: {
      params: Type.Object({ serverId: Type.String(), channelId: Type.String() }),
      body: Type.Object({
        name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
        topic: Type.Optional(Type.String({ maxLength: 1024 })),
        categoryId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      }),
      response: { 200: ChannelResponse },
    },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const { serverId, channelId } = request.params as { serverId: string; channelId: string };
    const userId = (request as AuthRequest).user.id;
    const body = request.body as { name?: string; topic?: string; categoryId?: string | null };

    const role = await requireMembership(this.db, serverId, userId, true);
    if (!role) return reply.code(403).send({ error: 'Forbidden' });

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) updates.name = body.name.toLowerCase().replace(/\s+/g, '-');
    if (body.topic !== undefined) updates.topic = body.topic;
    if (body.categoryId !== undefined) updates.categoryId = body.categoryId;

    const [updated] = await this.db
      .update(channels)
      .set(updates)
      .where(and(eq(channels.id, channelId), eq(channels.serverId, serverId)))
      .returning();

    return reply.send({
      ...updated,
      categoryId: updated.categoryId ?? null,
      topic: updated.topic ?? null,
      createdAt: updated.createdAt.toISOString(),
    });
  }.bind(fastify));

  // DELETE /servers/:serverId/channels/:channelId
  app.delete('/servers/:serverId/channels/:channelId', {
    preHandler: [fastify.authenticate],
    schema: {
      params: Type.Object({ serverId: Type.String(), channelId: Type.String() }),
      response: { 200: Type.Object({ success: Type.Boolean() }) },
    },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const { serverId, channelId } = request.params as { serverId: string; channelId: string };
    const userId = (request as AuthRequest).user.id;

    const role = await requireMembership(this.db, serverId, userId, true);
    if (!role) return reply.code(403).send({ error: 'Forbidden' });

    await this.db.delete(channels)
      .where(and(eq(channels.id, channelId), eq(channels.serverId, serverId)));

    return reply.send({ success: true });
  }.bind(fastify));

  // POST /servers/:serverId/categories
  app.post('/servers/:serverId/categories', {
    preHandler: [fastify.authenticate],
    schema: {
      params: Type.Object({ serverId: Type.String() }),
      body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }) }),
      response: { 201: CategoryResponse },
    },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const { serverId } = request.params as { serverId: string };
    const userId = (request as AuthRequest).user.id;
    const { name } = request.body as { name: string };

    const role = await requireMembership(this.db, serverId, userId, true);
    if (!role) return reply.code(403).send({ error: 'Forbidden' });

    const [category] = await this.db.insert(categories).values({
      serverId, name: name.toUpperCase(), position: 0,
    }).returning();

    return reply.code(201).send({ ...category });
  }.bind(fastify));
}
