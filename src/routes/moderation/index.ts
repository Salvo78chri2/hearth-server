import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { servers, serverMembers, serverInvites, serverBans } from '../../db/schema/index.js';
import { eq, and } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';

type AuthRequest = FastifyRequest & { user: { id: string } };

async function requireRole(
  db: FastifyInstance['db'],
  serverId: string,
  userId: string,
  minRole: 'admin' | 'owner'
) {
  const [m] = await db
    .select({ role: serverMembers.role })
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)));
  if (!m) return null;
  if (minRole === 'owner' && m.role !== 'owner') return null;
  if (minRole === 'admin' && m.role === 'member') return null;
  return m.role;
}

export default async function moderationRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  // -------------------------------------------------------------------------
  // Invite endpoints
  // -------------------------------------------------------------------------

  // POST /servers/:id/invites — create invite
  app.post(
    '/servers/:id/invites',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        body: Type.Object({
          maxUses: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
          expiresIn: Type.Optional(Type.Integer({ minimum: 3600, maximum: 604800 })), // seconds
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { id: serverId } = request.params as { id: string };
      const { maxUses, expiresIn } = request.body as {
        maxUses?: number;
        expiresIn?: number;
      };

      const role = await requireRole(this.db, serverId, userId, 'admin');
      if (!role) return reply.code(403).send({ error: 'Forbidden' });

      const code = randomBytes(4).toString('hex'); // e.g. "a1b2c3d4"
      const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;

      const [invite] = await this.db
        .insert(serverInvites)
        .values({
          serverId,
          creatorId: userId,
          code,
          maxUses: maxUses ?? null,
          expiresAt,
        })
        .returning();

      return reply.code(201).send({
        ...invite,
        createdAt: invite.createdAt.toISOString(),
        expiresAt: invite.expiresAt ? invite.expiresAt.toISOString() : null,
      });
    }.bind(fastify)
  );

  // GET /servers/:id/invites — list invites
  app.get(
    '/servers/:id/invites',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { id: serverId } = request.params as { id: string };

      const role = await requireRole(this.db, serverId, userId, 'admin');
      if (!role) return reply.code(403).send({ error: 'Forbidden' });

      const invites = await this.db
        .select()
        .from(serverInvites)
        .where(eq(serverInvites.serverId, serverId));

      return reply.send(
        invites.map((inv) => ({
          ...inv,
          createdAt: inv.createdAt.toISOString(),
          expiresAt: inv.expiresAt ? inv.expiresAt.toISOString() : null,
        }))
      );
    }.bind(fastify)
  );

  // DELETE /invites/:code — delete invite
  app.delete(
    '/invites/:code',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ code: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { code } = request.params as { code: string };

      const [invite] = await this.db
        .select()
        .from(serverInvites)
        .where(eq(serverInvites.code, code));

      if (!invite) return reply.code(404).send({ error: 'Not found' });

      const role = await requireRole(this.db, invite.serverId, userId, 'admin');
      if (!role) return reply.code(403).send({ error: 'Forbidden' });

      await this.db.delete(serverInvites).where(eq(serverInvites.code, code));
      return reply.send({ success: true });
    }.bind(fastify)
  );

  // POST /invites/:code/join — join server via invite
  app.post(
    '/invites/:code/join',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ code: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { code } = request.params as { code: string };

      const [invite] = await this.db
        .select()
        .from(serverInvites)
        .where(eq(serverInvites.code, code));

      if (!invite) return reply.code(404).send({ error: 'Invalid invite code' });

      // Check expiry
      if (invite.expiresAt && invite.expiresAt < new Date()) {
        return reply.code(410).send({ error: 'Invite has expired' });
      }

      // Check max uses
      if (invite.maxUses !== null && invite.useCount >= invite.maxUses) {
        return reply.code(410).send({ error: 'Invite has reached max uses' });
      }

      // Check if already a member
      const [existing] = await this.db
        .select()
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, invite.serverId), eq(serverMembers.userId, userId)));

      if (existing) {
        const [server] = await this.db
          .select()
          .from(servers)
          .where(eq(servers.id, invite.serverId));
        return reply.send({ serverId: server.id, serverName: server.name, alreadyMember: true });
      }

      // Add to server
      await this.db.insert(serverMembers).values({
        serverId: invite.serverId,
        userId,
        role: 'member',
      });

      // Increment use count
      await this.db
        .update(serverInvites)
        .set({ useCount: invite.useCount + 1 })
        .where(eq(serverInvites.id, invite.id));

      const [server] = await this.db
        .select()
        .from(servers)
        .where(eq(servers.id, invite.serverId));

      return reply.code(201).send({ serverId: server.id, serverName: server.name });
    }.bind(fastify)
  );

  // -------------------------------------------------------------------------
  // Role management
  // -------------------------------------------------------------------------

  // PATCH /servers/:id/members/:userId/role — change member role (owner only)
  app.patch(
    '/servers/:id/members/:memberId/role',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String(), memberId: Type.String() }),
        body: Type.Object({ role: Type.Union([Type.Literal('admin'), Type.Literal('member')]) }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { id: serverId, memberId } = request.params as { id: string; memberId: string };
      const { role } = request.body as { role: 'admin' | 'member' };

      // Only owner can change roles
      const callerRole = await requireRole(this.db, serverId, userId, 'owner');
      if (!callerRole) return reply.code(403).send({ error: 'Forbidden' });

      // Can't change owner's role
      const [target] = await this.db
        .select({ role: serverMembers.role })
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, memberId)));

      if (!target) return reply.code(404).send({ error: 'Member not found' });
      if (target.role === 'owner') return reply.code(403).send({ error: 'Cannot change owner role' });

      await this.db
        .update(serverMembers)
        .set({ role })
        .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, memberId)));

      return reply.send({ success: true, role });
    }.bind(fastify)
  );

  // -------------------------------------------------------------------------
  // Kick
  // -------------------------------------------------------------------------

  // DELETE /servers/:id/members/:memberId — kick
  app.delete(
    '/servers/:id/members/:memberId',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String(), memberId: Type.String() }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const userId = (request as AuthRequest).user.id;
      const { id: serverId, memberId } = request.params as { id: string; memberId: string };

      const callerRole = await requireRole(this.db, serverId, userId, 'admin');
      if (!callerRole) return reply.code(403).send({ error: 'Forbidden' });

      const [target] = await this.db
        .select({ role: serverMembers.role })
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, memberId)));

      if (!target) return reply.code(404).send({ error: 'Member not found' });
      if (target.role === 'owner') return reply.code(403).send({ error: 'Cannot kick owner' });
      if (target.role === 'admin' && callerRole !== 'owner') {
        return reply.code(403).send({ error: 'Only owner can kick admins' });
      }

      await this.db
        .delete(serverMembers)
        .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, memberId)));

      return reply.send({ success: true });
    }.bind(fastify)
  );

  // -------------------------------------------------------------------------
  // Bans
  // -------------------------------------------------------------------------

  // POST /servers/:id/bans — ban user
  app.post(
    '/servers/:id/bans',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String() }),
        body: Type.Object({
          userId: Type.String(),
          reason: Type.Optional(Type.String({ maxLength: 512 })),
        }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const callerId = (request as AuthRequest).user.id;
      const { id: serverId } = request.params as { id: string };
      const { userId: targetId, reason } = request.body as { userId: string; reason?: string };

      const callerRole = await requireRole(this.db, serverId, callerId, 'admin');
      if (!callerRole) return reply.code(403).send({ error: 'Forbidden' });

      const [target] = await this.db
        .select({ role: serverMembers.role })
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, targetId)));

      if (target?.role === 'owner') return reply.code(403).send({ error: 'Cannot ban owner' });
      if (target?.role === 'admin' && callerRole !== 'owner') {
        return reply.code(403).send({ error: 'Only owner can ban admins' });
      }

      // Remove from server
      await this.db
        .delete(serverMembers)
        .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, targetId)));

      // Insert ban (remove existing first to avoid duplicates)
      await this.db
        .delete(serverBans)
        .where(and(eq(serverBans.serverId, serverId), eq(serverBans.userId, targetId)));
      await this.db
        .insert(serverBans)
        .values({ serverId, userId: targetId, bannedBy: callerId, reason: reason ?? null });

      return reply.code(201).send({ success: true });
    }.bind(fastify)
  );

  // DELETE /servers/:id/bans/:userId — unban
  app.delete(
    '/servers/:id/bans/:targetId',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: Type.Object({ id: Type.String(), targetId: Type.String() }),
      },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const callerId = (request as AuthRequest).user.id;
      const { id: serverId, targetId } = request.params as { id: string; targetId: string };

      const callerRole = await requireRole(this.db, serverId, callerId, 'admin');
      if (!callerRole) return reply.code(403).send({ error: 'Forbidden' });

      await this.db
        .delete(serverBans)
        .where(and(eq(serverBans.serverId, serverId), eq(serverBans.userId, targetId)));

      return reply.send({ success: true });
    }.bind(fastify)
  );

  // GET /servers/:id/bans — list bans
  app.get(
    '/servers/:id/bans',
    {
      preHandler: [fastify.authenticate],
      schema: { params: Type.Object({ id: Type.String() }) },
    },
    async function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const callerId = (request as AuthRequest).user.id;
      const { id: serverId } = request.params as { id: string };

      const role = await requireRole(this.db, serverId, callerId, 'admin');
      if (!role) return reply.code(403).send({ error: 'Forbidden' });

      const { users: usersTable } = await import('../../db/schema/users.js');
      const bans = await this.db
        .select({
          userId: serverBans.userId,
          reason: serverBans.reason,
          createdAt: serverBans.createdAt,
          email: usersTable.email,
          displayName: usersTable.displayName,
        })
        .from(serverBans)
        .innerJoin(usersTable, eq(usersTable.id, serverBans.userId))
        .where(eq(serverBans.serverId, serverId));

      return reply.send(
        bans.map((b) => ({
          ...b,
          displayName: b.displayName ?? null,
          createdAt: b.createdAt.toISOString(),
        }))
      );
    }.bind(fastify)
  );
}
