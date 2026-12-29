import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const { Pool } = pg;

const SQLITE_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  email TEXT UNIQUE,
  password_hash TEXT,
  oauth_provider TEXT,
  oauth_id TEXT,
  is_guest INTEGER NOT NULL DEFAULT 0,
  avatar_url TEXT NOT NULL,
  current_streak INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  focus_mins INTEGER NOT NULL DEFAULT 25,
  break_mins INTEGER NOT NULL DEFAULT 5,
  is_private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_room_ended ON sessions(room_id, ended_at DESC);

CREATE TABLE IF NOT EXISTS goal_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  goal_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('done', 'partial', 'missed')),
  created_at TEXT NOT NULL,
  UNIQUE (user_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_goal_logs_user_created ON goal_logs(user_id, created_at DESC);
`;

function toUtcDateKey(dateInput) {
  const d = new Date(dateInput);
  return d.toISOString().slice(0, 10);
}

function addDaysUtc(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function buildAvatarUrl(username) {
  const seed = encodeURIComponent(username.trim().toLowerCase());
  return `https://api.dicebear.com/9.x/initials/svg?seed=${seed}&backgroundColor=1e293b,0f172a,1d4ed8,047857,6d28d9`;
}

function computeStreakFromDates(dateStrings, todayStr = toUtcDateKey(new Date())) {
  const uniqueDates = new Set(dateStrings);
  if (uniqueDates.size === 0) return 0;

  let cursor = todayStr;
  if (!uniqueDates.has(cursor)) {
    const yesterday = addDaysUtc(todayStr, -1);
    if (!uniqueDates.has(yesterday)) {
      return 0;
    }
    cursor = yesterday;
  }

  let streak = 0;
  while (uniqueDates.has(cursor)) {
    streak += 1;
    cursor = addDaysUtc(cursor, -1);
  }
  return streak;
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    email: row.email || null,
    is_guest: Boolean(row.is_guest),
    avatar_url: row.avatar_url,
    current_streak: Number(row.current_streak || 0),
    created_at: row.created_at,
  };
}

function normalizeRoom(row) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    focus_mins: Number(row.focus_mins),
    break_mins: Number(row.break_mins),
    is_private: Boolean(row.is_private),
    created_at: row.created_at,
  };
}

export function createDatabase({ databaseUrl = '', sqlitePath = ':memory:' } = {}) {
  const usePostgres = Boolean(databaseUrl);
  let pool = null;
  let sqlite = null;

  async function init() {
    if (usePostgres) {
      pool = new Pool({ connectionString: databaseUrl });
      const schemaSql = fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'schema.sql'),
        'utf8'
      );
      await pool.query(schemaSql);
    } else {
      if (sqlitePath !== ':memory:') {
        fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
      }
      sqlite = new DatabaseSync(sqlitePath);
      sqlite.exec(SQLITE_DDL);

      // Safe migration for existing SQLite databases created before auth columns
      const cols = sqlite.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
      if (!cols.includes('email')) {
        sqlite.exec('ALTER TABLE users ADD COLUMN email TEXT');
        sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)');
      }
      if (!cols.includes('password_hash')) {
        sqlite.exec('ALTER TABLE users ADD COLUMN password_hash TEXT');
      }
      if (!cols.includes('is_guest')) {
        sqlite.exec('ALTER TABLE users ADD COLUMN is_guest INTEGER NOT NULL DEFAULT 0');
      }
      if (!cols.includes('oauth_provider')) {
        sqlite.exec('ALTER TABLE users ADD COLUMN oauth_provider TEXT');
      }
      if (!cols.includes('oauth_id')) {
        sqlite.exec('ALTER TABLE users ADD COLUMN oauth_id TEXT');
      }
    }
  }

  async function close() {
    if (pool) await pool.end();
    if (sqlite) sqlite.close();
  }

  async function getUserByUsername(username) {
    const normalized = username.trim();
    if (usePostgres) {
      const { rows } = await pool.query(
        'SELECT id, username, email, is_guest, avatar_url, current_streak, created_at FROM users WHERE LOWER(username) = LOWER($1)',
        [normalized]
      );
      return sanitizeUser(rows[0]);
    }
    const row = sqlite
      .prepare('SELECT id, username, email, is_guest, avatar_url, current_streak, created_at FROM users WHERE LOWER(username) = LOWER(?)')
      .get(normalized);
    return sanitizeUser(row);
  }

  async function getUserById(id) {
    if (usePostgres) {
      const { rows } = await pool.query(
        'SELECT id, username, email, is_guest, avatar_url, current_streak, created_at FROM users WHERE id = $1',
        [id]
      );
      return sanitizeUser(rows[0]);
    }
    const row = sqlite
      .prepare('SELECT id, username, email, is_guest, avatar_url, current_streak, created_at FROM users WHERE id = ?')
      .get(id);
    return sanitizeUser(row);
  }

  async function getUserWithHashByEmail(email) {
    const normalized = email.trim().toLowerCase();
    if (usePostgres) {
      const { rows } = await pool.query(
        'SELECT id, username, email, password_hash, is_guest, avatar_url, current_streak, created_at FROM users WHERE LOWER(email) = $1',
        [normalized]
      );
      return rows[0] || null;
    }
    return (
      sqlite
        .prepare('SELECT id, username, email, password_hash, is_guest, avatar_url, current_streak, created_at FROM users WHERE LOWER(email) = ?')
        .get(normalized) || null
    );
  }

  async function createGuestUser(preferredName = '') {
    const base = preferredName.trim().slice(0, 20) || `guest_${crypto.randomBytes(3).toString('hex')}`;
    let candidate = base;
    let existing = await getUserByUsername(candidate);
    if (existing && !existing.is_guest) {
      candidate = `${base.slice(0, 24)}_${crypto.randomBytes(2).toString('hex')}`;
      existing = null;
    }
    if (existing) {
      existing.current_streak = await recalculateStreak(existing.id);
      return existing;
    }

    const id = crypto.randomUUID();
    const avatar = buildAvatarUrl(candidate);
    const now = new Date().toISOString();

    if (usePostgres) {
      const { rows } = await pool.query(
        `INSERT INTO users (id, username, email, password_hash, is_guest, avatar_url, current_streak, created_at)
         VALUES ($1, $2, NULL, NULL, TRUE, $3, 0, $4)
         RETURNING id, username, email, is_guest, avatar_url, current_streak, created_at`,
        [id, candidate, avatar, now]
      );
      return sanitizeUser(rows[0]);
    }

    sqlite
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, is_guest, avatar_url, current_streak, created_at)
         VALUES (?, ?, NULL, NULL, 1, ?, 0, ?)`
      )
      .run(id, candidate, avatar, now);
    return sanitizeUser({ id, username: candidate, email: null, is_guest: 1, avatar_url: avatar, current_streak: 0, created_at: now });
  }

  async function createAuthenticatedUser({ username, email, passwordHash }) {
    const cleanName = username.trim().slice(0, 32);
    const cleanEmail = email.trim().toLowerCase();
    const id = crypto.randomUUID();
    const avatar = buildAvatarUrl(cleanName);
    const now = new Date().toISOString();

    if (usePostgres) {
      const { rows } = await pool.query(
        `INSERT INTO users (id, username, email, password_hash, is_guest, avatar_url, current_streak, created_at)
         VALUES ($1, $2, $3, $4, FALSE, $5, 0, $6)
         RETURNING id, username, email, is_guest, avatar_url, current_streak, created_at`,
        [id, cleanName, cleanEmail, passwordHash, avatar, now]
      );
      return sanitizeUser(rows[0]);
    }

    sqlite
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, is_guest, avatar_url, current_streak, created_at)
         VALUES (?, ?, ?, ?, 0, ?, 0, ?)`
      )
      .run(id, cleanName, cleanEmail, passwordHash, avatar, now);
    return sanitizeUser({ id, username: cleanName, email: cleanEmail, is_guest: 0, avatar_url: avatar, current_streak: 0, created_at: now });
  }

  async function findOrCreateOAuthUser({ provider, oauthId, email, displayName, avatarUrl }) {
    const cleanEmail = email ? email.trim().toLowerCase() : null;
    const providerStr = String(provider);
    const oauthIdStr = String(oauthId);

    // 1. Check existing OAuth link
    if (usePostgres) {
      const { rows } = await pool.query(
        'SELECT id, username, email, is_guest, avatar_url, current_streak, created_at FROM users WHERE oauth_provider = $1 AND oauth_id = $2',
        [providerStr, oauthIdStr]
      );
      if (rows[0]) return sanitizeUser(rows[0]);
    } else {
      const existingOAuth = sqlite
        .prepare('SELECT id, username, email, is_guest, avatar_url, current_streak, created_at FROM users WHERE oauth_provider = ? AND oauth_id = ?')
        .get(providerStr, oauthIdStr);
      if (existingOAuth) return sanitizeUser(existingOAuth);
    }

    // 2. Check existing user by verified email and link OAuth
    if (cleanEmail) {
      const byEmail = await getUserWithHashByEmail(cleanEmail);
      if (byEmail) {
        if (usePostgres) {
          await pool.query(
            'UPDATE users SET oauth_provider = $1, oauth_id = $2, is_guest = FALSE, avatar_url = COALESCE($3, avatar_url) WHERE id = $4',
            [providerStr, oauthIdStr, avatarUrl || null, byEmail.id]
          );
        } else {
          sqlite
            .prepare('UPDATE users SET oauth_provider = ?, oauth_id = ?, is_guest = 0, avatar_url = COALESCE(?, avatar_url) WHERE id = ?')
            .run(providerStr, oauthIdStr, avatarUrl || null, byEmail.id);
        }
        return getUserById(byEmail.id);
      }
    }

    // 3. Create new authenticated user with unique handle
    const rawBase = (displayName || (cleanEmail ? cleanEmail.split('@')[0] : 'focus_user'))
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 24) || 'focus_user';
    let handle = rawBase;
    while (await getUserByUsername(handle)) {
      handle = `${rawBase.slice(0, 20)}_${crypto.randomBytes(2).toString('hex')}`;
    }

    const id = crypto.randomUUID();
    const avatar = avatarUrl || buildAvatarUrl(handle);
    const now = new Date().toISOString();

    if (usePostgres) {
      const { rows } = await pool.query(
        `INSERT INTO users (id, username, email, password_hash, oauth_provider, oauth_id, is_guest, avatar_url, current_streak, created_at)
         VALUES ($1, $2, $3, NULL, $4, $5, FALSE, $6, 0, $7)
         RETURNING id, username, email, is_guest, avatar_url, current_streak, created_at`,
        [id, handle, cleanEmail, providerStr, oauthIdStr, avatar, now]
      );
      return sanitizeUser(rows[0]);
    }

    sqlite
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, oauth_provider, oauth_id, is_guest, avatar_url, current_streak, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, 0, ?, 0, ?)`
      )
      .run(id, handle, cleanEmail, providerStr, oauthIdStr, avatar, now);
    return sanitizeUser({ id, username: handle, email: cleanEmail, is_guest: 0, avatar_url: avatar, current_streak: 0, created_at: now });
  }

  async function createAuthSession(userId, ttlMs = 30 * 24 * 60 * 60_000) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const createdAt = now.toISOString();

    if (usePostgres) {
      await pool.query(
        'INSERT INTO auth_sessions (id, user_id, expires_at, created_at) VALUES ($1, $2, $3, $4)',
        [token, userId, expiresAt, createdAt]
      );
    } else {
      sqlite
        .prepare('INSERT INTO auth_sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
        .run(token, userId, expiresAt, createdAt);
    }
    return token;
  }

  async function getUserBySessionToken(token) {
    if (!token) return null;
    const nowIso = new Date().toISOString();
    let row = null;
    if (usePostgres) {
      const { rows } = await pool.query(
        `SELECT u.id, u.username, u.email, u.is_guest, u.avatar_url, u.current_streak, u.created_at, s.expires_at
         FROM auth_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = $1`,
        [token]
      );
      row = rows[0] || null;
    } else {
      row =
        sqlite
          .prepare(
            `SELECT u.id, u.username, u.email, u.is_guest, u.avatar_url, u.current_streak, u.created_at, s.expires_at
             FROM auth_sessions s
             JOIN users u ON u.id = s.user_id
             WHERE s.id = ?`
          )
          .get(token) || null;
    }

    if (!row) return null;
    if (new Date(row.expires_at).toISOString() <= nowIso) {
      await deleteAuthSession(token);
      return null;
    }
    const user = sanitizeUser(row);
    user.current_streak = await recalculateStreak(user.id);
    return user;
  }

  async function deleteAuthSession(token) {
    if (!token) return;
    if (usePostgres) {
      await pool.query('DELETE FROM auth_sessions WHERE id = $1', [token]);
    } else {
      sqlite.prepare('DELETE FROM auth_sessions WHERE id = ?').run(token);
    }
  }

  async function migrateGuestLogs(guestUserId, targetUserId) {
    if (!guestUserId || !targetUserId || guestUserId === targetUserId) return;
    const guest = await getUserById(guestUserId);
    if (!guest || !guest.is_guest) return;

    if (usePostgres) {
      const { rows: guestLogs } = await pool.query(
        'SELECT id, session_id, goal_text, status, created_at FROM goal_logs WHERE user_id = $1',
        [guestUserId]
      );
      for (const g of guestLogs) {
        await pool.query(
          `INSERT INTO goal_logs (id, user_id, session_id, goal_text, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (user_id, session_id) DO NOTHING`,
          [crypto.randomUUID(), targetUserId, g.session_id, g.goal_text, g.status, g.created_at]
        );
      }
      await pool.query('DELETE FROM users WHERE id = $1 AND is_guest = TRUE', [guestUserId]);
    } else {
      const guestLogs = sqlite
        .prepare('SELECT id, session_id, goal_text, status, created_at FROM goal_logs WHERE user_id = ?')
        .all(guestUserId);
      for (const g of guestLogs) {
        sqlite
          .prepare(
            `INSERT OR IGNORE INTO goal_logs (id, user_id, session_id, goal_text, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(crypto.randomUUID(), targetUserId, g.session_id, g.goal_text, g.status, g.created_at);
      }
      sqlite.prepare('DELETE FROM users WHERE id = ? AND is_guest = 1').run(guestUserId);
    }

    await recalculateStreak(targetUserId);
  }

  async function getOrCreateUser(username, avatarUrl) {
    const cleanName = username.trim().slice(0, 32);
    const existing = await getUserByUsername(cleanName);
    if (existing) {
      existing.current_streak = await recalculateStreak(existing.id);
      return existing;
    }

    const id = crypto.randomUUID();
    const avatar = avatarUrl || buildAvatarUrl(cleanName);
    const now = new Date().toISOString();

    if (usePostgres) {
      const { rows } = await pool.query(
        `INSERT INTO users (id, username, email, password_hash, is_guest, avatar_url, current_streak, created_at)
         VALUES ($1, $2, NULL, NULL, TRUE, $3, 0, $4)
         RETURNING id, username, email, is_guest, avatar_url, current_streak, created_at`,
        [id, cleanName, avatar, now]
      );
      return sanitizeUser(rows[0]);
    }

    sqlite
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, is_guest, avatar_url, current_streak, created_at)
         VALUES (?, ?, NULL, NULL, 1, ?, 0, ?)`
      )
      .run(id, cleanName, avatar, now);
    return sanitizeUser({ id, username: cleanName, email: null, is_guest: 1, avatar_url: avatar, current_streak: 0, created_at: now });
  }

  async function deleteRoomById(id) {
    if (usePostgres) {
      await pool.query('DELETE FROM rooms WHERE id = $1', [id]);
    } else {
      sqlite.prepare('DELETE FROM rooms WHERE id = ?').run(id);
    }
  }

  async function listAllRooms() {
    if (usePostgres) {
      const { rows } = await pool.query(
        'SELECT id, slug, name, description, focus_mins, break_mins, is_private, created_at FROM rooms'
      );
      return rows.map(normalizeRoom);
    }
    const rows = sqlite
      .prepare('SELECT id, slug, name, description, focus_mins, break_mins, is_private, created_at FROM rooms')
      .all();
    return rows.map(normalizeRoom);
  }
  async function listPublicRooms() {
    if (usePostgres) {
      const { rows } = await pool.query(
        `SELECT id, slug, name, description, focus_mins, break_mins, is_private, created_at
         FROM rooms WHERE is_private = FALSE ORDER BY created_at ASC`
      );
      return rows.map(normalizeRoom);
    }
    const rows = sqlite
      .prepare(
        `SELECT id, slug, name, description, focus_mins, break_mins, is_private, created_at
         FROM rooms WHERE is_private = 0 ORDER BY created_at ASC`
      )
      .all();
    return rows.map(normalizeRoom);
  }

  async function getRoomBySlug(slug) {
    if (usePostgres) {
      const { rows } = await pool.query(
        `SELECT id, slug, name, description, focus_mins, break_mins, is_private, created_at
         FROM rooms WHERE slug = $1`,
        [slug]
      );
      return normalizeRoom(rows[0]);
    }
    const row = sqlite
      .prepare(
        `SELECT id, slug, name, description, focus_mins, break_mins, is_private, created_at
         FROM rooms WHERE slug = ?`
      )
      .get(slug);
    return normalizeRoom(row);
  }

  async function getRoomById(id) {
    if (usePostgres) {
      const { rows } = await pool.query(
        `SELECT id, slug, name, description, focus_mins, break_mins, is_private, created_at
         FROM rooms WHERE id = $1`,
        [id]
      );
      return normalizeRoom(rows[0]);
    }
    const row = sqlite
      .prepare(
        `SELECT id, slug, name, description, focus_mins, break_mins, is_private, created_at
         FROM rooms WHERE id = ?`
      )
      .get(id);
    return normalizeRoom(row);
  }

  async function createRoom({ slug, name, description = '', focusMins = 25, breakMins = 5, isPrivate = false }) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    if (usePostgres) {
      const { rows } = await pool.query(
        `INSERT INTO rooms (id, slug, name, description, focus_mins, break_mins, is_private, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, slug, name, description, focus_mins, break_mins, is_private, created_at`,
        [id, slug, name, description, focusMins, breakMins, isPrivate, now]
      );
      return normalizeRoom(rows[0]);
    }

    sqlite
      .prepare(
        `INSERT INTO rooms (id, slug, name, description, focus_mins, break_mins, is_private, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, slug, name, description, focusMins, breakMins, isPrivate ? 1 : 0, now);
    return normalizeRoom({
      id,
      slug,
      name,
      description,
      focus_mins: focusMins,
      break_mins: breakMins,
      is_private: isPrivate ? 1 : 0,
      created_at: now,
    });
  }

  async function createSession({ roomId, startedAt, endedAt }) {
    const id = crypto.randomUUID();
    const startedIso = new Date(startedAt).toISOString();
    const endedIso = new Date(endedAt).toISOString();

    if (usePostgres) {
      const { rows } = await pool.query(
        `INSERT INTO sessions (id, room_id, started_at, ended_at)
         VALUES ($1, $2, $3, $4)
         RETURNING id, room_id, started_at, ended_at`,
        [id, roomId, startedIso, endedIso]
      );
      return rows[0];
    }

    sqlite
      .prepare('INSERT INTO sessions (id, room_id, started_at, ended_at) VALUES (?, ?, ?, ?)')
      .run(id, roomId, startedIso, endedIso);
    return { id, room_id: roomId, started_at: startedIso, ended_at: endedIso };
  }

  async function recalculateStreak(userId, todayStr = toUtcDateKey(new Date())) {
    let dates = [];
    if (usePostgres) {
      const { rows } = await pool.query(
        `SELECT s.ended_at
         FROM goal_logs g
         JOIN sessions s ON s.id = g.session_id
         WHERE g.user_id = $1 AND g.status IN ('done', 'partial')`,
        [userId]
      );
      dates = rows.map((r) => toUtcDateKey(r.ended_at));
    } else {
      const rows = sqlite
        .prepare(
          `SELECT s.ended_at
           FROM goal_logs g
           JOIN sessions s ON s.id = g.session_id
           WHERE g.user_id = ? AND g.status IN ('done', 'partial')`
        )
        .all(userId);
      dates = rows.map((r) => toUtcDateKey(r.ended_at));
    }

    const streak = computeStreakFromDates(dates, todayStr);
    if (usePostgres) {
      await pool.query('UPDATE users SET current_streak = $1 WHERE id = $2', [streak, userId]);
    } else {
      sqlite.prepare('UPDATE users SET current_streak = ? WHERE id = ?').run(streak, userId);
    }
    return streak;
  }

  async function upsertGoalLog({ userId, sessionId, goalText, status }) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    if (usePostgres) {
      const { rows } = await pool.query(
        `INSERT INTO goal_logs (id, user_id, session_id, goal_text, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, session_id)
         DO UPDATE SET goal_text = EXCLUDED.goal_text, status = EXCLUDED.status
         RETURNING id, user_id, session_id, goal_text, status, created_at`,
        [id, userId, sessionId, goalText, status, now]
      );
      const streak = await recalculateStreak(userId);
      return { log: rows[0], current_streak: streak };
    }

    sqlite
      .prepare(
        `INSERT INTO goal_logs (id, user_id, session_id, goal_text, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, session_id)
         DO UPDATE SET goal_text = excluded.goal_text, status = excluded.status`
      )
      .run(id, userId, sessionId, goalText, status, now);

    const log = sqlite
      .prepare(
        'SELECT id, user_id, session_id, goal_text, status, created_at FROM goal_logs WHERE user_id = ? AND session_id = ?'
      )
      .get(userId, sessionId);
    const streak = await recalculateStreak(userId);
    return { log, current_streak: streak };
  }

  async function getUserHeatmapAndStats(username, days = 364) {
    const user = await getUserByUsername(username);
    if (!user) return null;

    let rows = [];
    if (usePostgres) {
      const res = await pool.query(
        `SELECT g.id, g.goal_text, g.status, g.created_at,
                s.started_at, s.ended_at,
                r.name AS room_name, r.slug AS room_slug, r.focus_mins
         FROM goal_logs g
         JOIN sessions s ON s.id = g.session_id
         JOIN rooms r ON r.id = s.room_id
         WHERE g.user_id = $1
         ORDER BY s.ended_at DESC`,
        [user.id]
      );
      rows = res.rows;
    } else {
      rows = sqlite
        .prepare(
          `SELECT g.id, g.goal_text, g.status, g.created_at,
                  s.started_at, s.ended_at,
                  r.name AS room_name, r.slug AS room_slug, r.focus_mins
           FROM goal_logs g
           JOIN sessions s ON s.id = g.session_id
           JOIN rooms r ON r.id = s.room_id
           WHERE g.user_id = ?
           ORDER BY s.ended_at DESC`
        )
        .all(user.id);
    }

    const todayStr = toUtcDateKey(new Date());
    const todayDow = new Date(`${todayStr}T00:00:00.000Z`).getUTCDay(); // 0=Sun..6=Sat
    const totalDays = Math.max(days, 52 * 7);
    const startDateStr = addDaysUtc(todayStr, -(51 * 7 + todayDow));
    const countByDate = new Map();
    const activeDates = [];

    let totalSessions = 0;
    let doneCount = 0;
    let partialCount = 0;
    let missedCount = 0;
    let totalFocusMinutes = 0;

    for (const row of rows) {
      totalSessions += 1;
      if (row.status === 'done') doneCount += 1;
      else if (row.status === 'partial') partialCount += 1;
      else missedCount += 1;

      if (row.status !== 'missed') {
        totalFocusMinutes += Number(row.focus_mins || 25);
        activeDates.push(toUtcDateKey(row.ended_at));
      }

      const key = toUtcDateKey(row.ended_at);
      const entry = countByDate.get(key) || { total: 0, done: 0 };
      entry.total += 1;
      if (row.status === 'done') entry.done += 1;
      countByDate.set(key, entry);
    }

    const currentStreak = computeStreakFromDates(activeDates, todayStr);
    if (currentStreak !== user.current_streak) {
      user.current_streak = currentStreak;
      if (usePostgres) {
        await pool.query('UPDATE users SET current_streak = $1 WHERE id = $2', [currentStreak, user.id]);
      } else {
        sqlite.prepare('UPDATE users SET current_streak = ? WHERE id = ?').run(currentStreak, user.id);
      }
    }

    const heatmap = [];
    const spanDays = 51 * 7 + todayDow + 1;
    for (let i = 0; i < spanDays; i += 1) {
      const date = addDaysUtc(startDateStr, i);
      const entry = countByDate.get(date) || { total: 0, done: 0 };
      heatmap.push({ date, count: entry.total, doneCount: entry.done });
    }

    return {
      user,
      stats: {
        totalSessions,
        doneCount,
        partialCount,
        missedCount,
        totalFocusMinutes,
        currentStreak,
      },
      heatmap,
      recentLogs: rows.slice(0, 20),
    };
  }

  return {
    engine: usePostgres ? 'postgres' : 'sqlite',
    init,
    close,
    getUserByUsername,
    getUserById,
    getUserWithHashByEmail,
    createGuestUser,
    createAuthenticatedUser,
    findOrCreateOAuthUser,
    createAuthSession,
    getUserBySessionToken,
    deleteAuthSession,
    migrateGuestLogs,
    getOrCreateUser,
    listPublicRooms,
    listAllRooms,
    getRoomBySlug,
    getRoomById,
    createRoom,
    deleteRoomById,
    createSession,
    upsertGoalLog,
    recalculateStreak,
    getUserHeatmapAndStats,
  };
}
