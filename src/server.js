import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { config } from './config.js';
import { createDatabase } from './db/index.js';
import { seedDefaultRooms } from './db/seed.js';
import { createPresenceStore } from './state/presenceStore.js';
import { createRoomEngine } from './state/roomEngine.js';
import { createApiRouter } from './routes/api.js';
import { registerSocketHandlers } from './socket/handlers.js';

export async function createAppServer(overrides = {}) {
  const cfg = { ...config, ...overrides };
  const db = createDatabase({
    databaseUrl: cfg.databaseUrl,
    sqlitePath: cfg.sqlitePath,
  });
  await db.init();
  await seedDefaultRooms(db);

  const store = createPresenceStore({
    redisUrl: cfg.redisUrl,
    presenceTtlMs: cfg.presenceTtlMs,
  });
  await store.init();

  const engine = createRoomEngine({
    db,
    store,
    cleanupSweepMs: cfg.cleanupSweepMs,
  });

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api', createApiRouter({ db, store, engine, cfg }));

  const publicDir = path.join(cfg.rootDir, 'public');
  app.use(express.static(publicDir));

  app.get('*', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  const httpServer = http.createServer(app);
  const io = new SocketIOServer(httpServer, {
    cors: { origin: '*' },
  });

  registerSocketHandlers({ io, db, store, engine });
  engine.start();

  async function shutdown() {
    engine.stop();
    await new Promise((resolve) => io.close(() => resolve()));
    await store.close();
    await db.close();
  }

  return { app, httpServer, io, db, store, engine, shutdown };
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { httpServer, db, store } = await createAppServer();
  httpServer.listen(config.port, () => {
    console.log(
      `[Silent Deep-Work] listening on http://localhost:${config.port} (db=${db.engine}, store=${store.backend})`
    );
  });
}
