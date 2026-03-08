import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, or, gt } from 'drizzle-orm';
import { refreshTokens } from '../../db/schema/index.js';
import {
  hashToken,
  signAccessToken,
  generateRefreshToken,
  calculateExpiry,
} from '../../services/auth.service.js';
import type { RefreshBodyType } from './schemas.js';

export async function refreshHandler(
  this: FastifyInstance,
  request: FastifyRequest<{ Body: RefreshBodyType }>,
  reply: FastifyReply
) {
  const { refreshToken } = request.body;
  const presentedHash = hashToken(refreshToken);

  // 1. Look up by CURRENT tokenHash OR by previousTokenHash within 10s grace window
  const storedToken = await this.db.query.refreshTokens.findFirst({
    where: or(
      eq(refreshTokens.tokenHash, presentedHash),
      and(
        eq(refreshTokens.previousTokenHash, presentedHash),
        gt(refreshTokens.rotatedAt, new Date(Date.now() - 10_000))
      )
    ),
  });

  // 2. Not found or expired -> 401
  if (!storedToken || storedToken.expiresAt < new Date()) {
    return reply
      .code(401)
      .send({ error: 'Invalid or expired refresh token' });
  }

  // 3. GRACE PERIOD HIT: token matches previousTokenHash and within 10s
  //    Return a new access token but do NOT rotate again.
  if (storedToken.previousTokenHash === presentedHash) {
    const accessToken = await signAccessToken(
      this.config.JWT_SECRET,
      storedToken.userId,
      this.config.JWT_ACCESS_EXPIRY
    );
    // Return the presented token back since the client may not have the new one yet
    return reply.send({ accessToken, refreshToken: refreshToken });
  }

  // 4. REPLAY DETECTION: Token was already rotated (has rotatedAt + previousTokenHash set)
  //    AND grace period has expired (we didn't match grace window above).
  //    This means a stolen token is being reused. Revoke ALL user tokens.
  if (storedToken.rotatedAt && storedToken.previousTokenHash) {
    await this.db
      .delete(refreshTokens)
      .where(eq(refreshTokens.userId, storedToken.userId));
    return reply
      .code(401)
      .send({ error: 'Token reuse detected. All sessions revoked.' });
  }

  // 5. NORMAL ROTATION: First time this token is being used for refresh.
  //    Generate new tokens, store new hash, move current hash to previousTokenHash.
  const newRefresh = generateRefreshToken();
  const accessToken = await signAccessToken(
    this.config.JWT_SECRET,
    storedToken.userId,
    this.config.JWT_ACCESS_EXPIRY
  );

  await this.db
    .update(refreshTokens)
    .set({
      tokenHash: newRefresh.hash,
      previousTokenHash: storedToken.tokenHash,
      rotatedAt: new Date(),
    })
    .where(eq(refreshTokens.id, storedToken.id));

  return reply.send({
    accessToken,
    refreshToken: newRefresh.token,
  });
}
