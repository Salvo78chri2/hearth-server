import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { servers, serverMembers, channels, categories } from '../../db/schema/index.js';
import { eq, and, inArray } from 'drizzle-orm';
import { avatarUploadHandler as iconUploadHandler } from '../users/avatar.js';

type AuthRequest = FastifyRequest & { user: { id: string } };

const ServerResponse = Type.Object({
  id: Type.String(),
  name: Type.String(),
  description: Type.Union([Type.String(), Type.Null()]),
  iconUrl: Type.Union([Type.String(), Type.Null()]),
  bannerUrl: Type.Union([Type.String(), Type.Null()]),
  ownerId: Type.String(),
  role: Type.String(),
  createdAt: Type.String(),
});

export default async function serverRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  // POST /servers — create a server
  app.post('/servers', {
    preHandler: [fastify.authenticate],
    schema: {
      body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }) }),
      response: { 201: ServerResponse },
    },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const userId = (request as AuthRequest).user.id;
    const { name } = request.body as { name: string };

    const [server] = await this.db.insert(servers).values({
      name,
      ownerId: userId,
    }).returning();

    // Add owner as member
    await this.db.insert(serverMembers).values({
      serverId: server.id,
      userId,
      role: 'owner',
    });

    // Create default General category + channels
    const [cat] = await this.db.insert(categories).values({
      serverId: server.id,
      name: 'GENERAL',
      position: 0,
    }).returning();

    await this.db.insert(channels).values([
      { serverId: server.id, categoryId: cat.id, name: 'general', type: 'text', position: 0 },
      { serverId: server.id, categoryId: cat.id, name: 'General', type: 'voice', position: 1 },
    ]);

    return reply.code(201).send({
      ...server,
      role: 'owner',
      description: server.description ?? null,
      iconUrl: server.iconUrl ?? null,
      bannerUrl: server.bannerUrl ?? null,
      createdAt: server.createdAt.toISOString(),
    });
  }.bind(fastify));

  // GET /servers — list user's servers
  app.get('/servers', {
    preHandler: [fastify.authenticate],
    schema: { response: { 200: Type.Array(ServerResponse) } },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const userId = (request as AuthRequest).user.id;

    const memberships = await this.db
      .select({
        serverId: serverMembers.serverId,
        role: serverMembers.role,
      })
      .from(serverMembers)
      .where(eq(serverMembers.userId, userId));

    if (memberships.length === 0) return reply.send([]);

    const serverIds = memberships.map(m => m.serverId);
    const roleMap = Object.fromEntries(memberships.map(m => [m.serverId, m.role]));

    const serverList = await this.db
      .select()
      .from(servers)
      .where(inArray(servers.id, serverIds));

    return reply.send(serverList.map(s => ({
      ...s,
      role: roleMap[s.id],
      description: s.description ?? null,
      iconUrl: s.iconUrl ?? null,
      bannerUrl: s.bannerUrl ?? null,
      createdAt: s.createdAt.toISOString(),
    })));
  }.bind(fastify));

  // PATCH /servers/:id — update server settings
  app.patch('/servers/:id', {
    preHandler: [fastify.authenticate],
    schema: {
      params: Type.Object({ id: Type.String() }),
      body: Type.Object({
        name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
        description: Type.Optional(Type.Union([Type.String({ maxLength: 1024 }), Type.Null()])),
        iconUrl: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        bannerUrl: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      }),
      response: { 200: ServerResponse },
    },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const userId = (request as AuthRequest).user.id;
    const { id } = request.params as { id: string };
    const body = request.body as {
      name?: string;
      description?: string | null;
      iconUrl?: string | null;
      bannerUrl?: string | null;
    };

    // Must be owner or admin
    const [membership] = await this.db
      .select({ role: serverMembers.role })
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, id), eq(serverMembers.userId, userId)));

    if (!membership || (membership.role !== 'owner' && membership.role !== 'admin')) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) updates.name = body.name;
    if (body.description !== undefined) updates.description = body.description;
    if (body.iconUrl !== undefined) updates.iconUrl = body.iconUrl;
    if (body.bannerUrl !== undefined) updates.bannerUrl = body.bannerUrl;

    const [updated] = await this.db
      .update(servers)
      .set(updates)
      .where(eq(servers.id, id))
      .returning();

    return reply.send({
      ...updated,
      role: membership.role,
      description: updated.description ?? null,
      iconUrl: updated.iconUrl ?? null,
      bannerUrl: updated.bannerUrl ?? null,
      createdAt: updated.createdAt.toISOString(),
    });
  }.bind(fastify));

  // DELETE /servers/:id — delete (owner only)
  app.delete('/servers/:id', {
    preHandler: [fastify.authenticate],
    schema: { params: Type.Object({ id: Type.String() }), response: { 200: Type.Object({ success: Type.Boolean() }) } },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const userId = (request as AuthRequest).user.id;
    const { id } = request.params as { id: string };

    const [server] = await this.db.select().from(servers).where(eq(servers.id, id));
    if (!server || server.ownerId !== userId) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    await this.db.delete(servers).where(eq(servers.id, id));
    return reply.send({ success: true });
  }.bind(fastify));

  // GET /servers/:id/members
  app.get('/servers/:id/members', {
    preHandler: [fastify.authenticate],
    schema: {
      params: Type.Object({ id: Type.String() }),
      response: {
        200: Type.Array(Type.Object({
          userId: Type.String(),
          role: Type.String(),
          email: Type.String(),
          displayName: Type.Union([Type.String(), Type.Null()]),
          avatarUrl: Type.Union([Type.String(), Type.Null()]),
          joinedAt: Type.String(),
        })),
      },
    },
  }, async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    const userId = (request as AuthRequest).user.id;

    const { users: usersTable } = await import('../../db/schema/users.js');
    const members = await this.db
      .select({
        userId: serverMembers.userId,
        role: serverMembers.role,
        joinedAt: serverMembers.joinedAt,
        email: usersTable.email,
        displayName: usersTable.displayName,
        avatarUrl: usersTable.avatarUrl,
      })
      .from(serverMembers)
      .innerJoin(usersTable, eq(usersTable.id, serverMembers.userId))
      .where(eq(serverMembers.serverId, id));

    // Verify requester is a member
    if (!members.some(m => m.userId === userId)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    return reply.send(members.map(m => ({
      ...m,
      displayName: m.displayName ?? null,
      avatarUrl: m.avatarUrl ?? null,
      joinedAt: m.joinedAt.toISOString(),
    })));
  }.bind(fastify));
}
