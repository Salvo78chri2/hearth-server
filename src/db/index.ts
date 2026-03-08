import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index.js';

export function createDb(databaseUrl: string) {
  const queryClient = postgres(databaseUrl, {
    max: 5,              // Neon free tier -- limit connections
    idle_timeout: 20,   // Close idle connections after 20s
    connect_timeout: 10, // Timeout connecting after 10s
  });

  const db = drizzle({ client: queryClient, schema });
  return { db, queryClient };
}
