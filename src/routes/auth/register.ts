import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { refreshTokens } from '../../db/schema/index.js';
import {
  hashPassword,
  signAccessToken,
  generateRefreshToken,
  calculateExpiry,
} from '../../services/auth.service.js';
import { createUser, findUserByEmail } from '../../services/user.service.js';
import type { RegisterBodyType } from './schemas.js';

export async function registerHandler(
  this: FastifyInstance,
  request: FastifyRequest<{ Body: RegisterBodyType }>,
  reply: FastifyReply
) {
  const { email, password } = request.body;

  // Check if user already exists
  const existingUser = await findUserByEmail(this.db, email);
  if (existingUser) {
    return reply.code(409).send({ error: 'Email already registered' });
  }

  // Hash the password with argon2id
  const passwordHash = await hashPassword(password);

  // Create the user
  const user = await createUser(this.db, { email, passwordHash });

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

  return reply.code(201).send({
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
