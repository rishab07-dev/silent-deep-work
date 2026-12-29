import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const port = Number(process.env.PORT || 3000);

export const config = {
  port,
  appBaseUrl: (process.env.APP_BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
  databaseUrl: process.env.DATABASE_URL || '',
  redisUrl: process.env.REDIS_URL || '',
  sqlitePath: process.env.SQLITE_PATH || path.join(rootDir, 'data', 'silent_deep_work.db'),
  presenceTtlMs: Number(process.env.PRESENCE_TTL_MS || 30_000),
  heartbeatIntervalMs: Number(process.env.HEARTBEAT_INTERVAL_MS || 10_000),
  cleanupSweepMs: Number(process.env.CLEANUP_SWEEP_MS || 5_000),
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  githubClientId: process.env.GITHUB_CLIENT_ID || '',
  githubClientSecret: process.env.GITHUB_CLIENT_SECRET || '',
  rootDir,
};
