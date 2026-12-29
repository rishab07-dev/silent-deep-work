# Silent Deep-Work Accountability Rooms

Body-doubling focus rooms with enforced silence during work blocks and structured 5-minute check-ins.

## Architecture

- **Server-Authoritative Timer Sync** ([src/state/roomEngine.js](src/state/roomEngine.js)): The server owns each room's `phase` (`FOCUS` | `BREAK`), `phaseStartedAt`, and `phaseEndsAt` UTC timestamp. Clients compute their clock offset from `serverNow` on join and every heartbeat `pong`.
- **Backend-Enforced State Machine** ([src/socket/handlers.js](src/socket/handlers.js), [src/routes/api.js](src/routes/api.js)): Both WebSocket `send_message` and `POST /api/rooms/:slug/messages` reject messages with `403 CHAT_LOCKED` whenever the room is in `FOCUS`.
- **Presence & Ghost Cleanup** ([src/state/presenceStore.js](src/state/presenceStore.js)): WebSocket heartbeats every 10s refresh a 30s TTL per room member (backed by Redis `SET ... PX` when `REDIS_URL` is set, or an identical in-memory TTL store standalone). Disconnected "ghost" users are swept automatically after 30s.
- **Proof of Work** ([src/db/index.js](src/db/index.js), [src/db/schema.sql](src/db/schema.sql)): Completed focus blocks and goal outcomes (`done` / `partial` / `missed`) are persisted to PostgreSQL (or built-in `node:sqlite` when `DATABASE_URL` is unset) to power the 16-week focus heatmap and daily streak.

## Quick Start (Standalone)

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Running with PostgreSQL + Redis

```bash
docker compose up -d
# Copy .env.example to .env and uncomment DATABASE_URL and REDIS_URL
npm start
```

## Tests

```bash
npm test
```
