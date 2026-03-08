import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { refreshTokens } from '../../db/schema/index.js';
import {
  verifyPassword,
  signAccessToken,
  generateRefreshToken,
  calculateExpiry,
} from '../../services/auth.service.js';
import { findUserByEmail } from '../../services/user.service.js';
import type { LoginBodyType } from './schemas.js';

export async function loginHandler(
  this: FastifyInstance,
  request: FastifyRequest<{ Body: LoginBodyType }>,
  reply: FastifyReply
) {
  const { email, password } = request.body;

  // Find user -- use same error message for missing user and wrong password to prevent enumeration
  const user = await findUserByEmail(this.db, email);
  if (!user) {
    return reply.code(401).send({ error: 'Invalid email or password' });
  }

  // Verify password
  const isValid = await verifyPassword(user.passwordHash, password);
  if (!isValid) {
    return reply.code(401).send({ error: 'Invalid email or password' });
  }

  // Generate tokens
  const accessToken = await signAccessToken(
    this.config.JWT_SECRET,
    user.id,
    this.config.JWT_ACCESS_EXPIRY
  );
  const refreshData = generateRefreshToken();

  // Store the hashed refresh token
  await this.db.insert(refreshTokens).values({
    userId: user.id,
    tokenHash: refreshData.hash,
    expiresAt: calculateExpiry(this.config.JWT_REFRESH_EXPIRY),
  });

  return reply.send({
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName ?? null,
      createdAt: user.createdAt.toISOString(),
    },
    accessToken,
    refreshToken: refreshData.token,
  });
}
