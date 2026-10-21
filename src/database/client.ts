import { neonConfig, Pool } from '@neondatabase/serverless';
import * as schema from './schema';
import ws from 'ws';
import { drizzle } from 'drizzle-orm/neon-serverless';

neonConfig.webSocketConstructor = ws;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL!,
});

export const db = drizzle(pool, { schema });
