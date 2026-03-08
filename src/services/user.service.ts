import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../db/schema/index.js';
import { users } from '../db/schema/index.js';

// Derive the DB type from drizzle's postgres-js driver with our schema
export type DB = ReturnType<typeof drizzle<typeof schema>>;

export async function createUser(
  db: DB,
  data: { email: string; passwordHash: string }
) {
  const [user] = await db
    .insert(users)
    .values({
      email: data.email.toLowerCase().trim(),
      passwordHash: data.passwordHash,
    })
    .returning({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      createdAt: users.createdAt,
    });
  return user;
}

export async function findUserByEmail(db: DB, email: string) {
  return db.query.users.findFirst({
    where: eq(users.email, email.toLowerCase().trim()),
  });
}

export async function findUserById(db: DB, id: string) {
  return db.query.users.findFirst({
    where: eq(users.id, id),
    columns: {
      id: true,
      email: true,
      displayName: true,
      avatarUrl: true,
      createdAt: true,
    },
  });
}
