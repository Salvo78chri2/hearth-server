import argon2 from 'argon2';
import * as jose from 'jose';
import { createHash, randomBytes } from 'node:crypto';

// Hash a password using argon2id (library defaults: timeCost=3, memoryCost=65536, parallelism=4)
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password);
}

// Verify a password against a stored argon2 hash
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  return argon2.verify(hash, password);
}

// Sign a short-lived JWT access token
// Takes the JWT_SECRET string and userId, returns signed JWT string
export async function signAccessToken(
  secret: string,
  userId: string,
  expiry: string = '15m'
): Promise<string> {
  const encodedSecret = new TextEncoder().encode(secret);
  return new jose.SignJWT({ sub: userId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(expiry)
    .sign(encodedSecret);
}

// Verify a JWT access token, returns the payload with { sub: userId }
export async function verifyAccessToken(
  secret: string,
  token: string
): Promise<jose.JWTPayload> {
  const encodedSecret = new TextEncoder().encode(secret);
  const { payload } = await jose.jwtVerify(token, encodedSecret);
  return payload;
}

// Generate a cryptographically random refresh token (opaque, not a JWT)
// Returns both the raw token (sent to client) and its SHA-256 hash (stored in DB)
export function generateRefreshToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('hex');
  const hash = hashToken(token);
  return { token, hash };
}

// SHA-256 hash a token string (for storage and lookup)
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// Verify a JWT token and return its payload (used by Socket.io middleware)
export async function jwtVerify(secret: string, token: string): Promise<{ sub: string }> {
  const { jwtVerify: verify } = await import('jose');
  const key = new TextEncoder().encode(secret);
  const { payload } = await verify(token, key);
  if (!payload.sub) throw new Error('Invalid token: missing subject');
  return payload as { sub: string };
}

// Calculate refresh token expiry date from a duration string like '30d'
export function calculateExpiry(duration: string): Date {
  const match = duration.match(/^(\d+)([dhms])$/);
  if (!match) throw new Error(`Invalid duration format: ${duration}`);
  const [, value, unit] = match;
  const ms = {
    d: 86400000,
    h: 3600000,
    m: 60000,
    s: 1000,
  }[unit]!;
  return new Date(Date.now() + parseInt(value) * ms);
}
