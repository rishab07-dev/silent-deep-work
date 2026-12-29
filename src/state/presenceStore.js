import { EventEmitter } from 'node:events';
import Redis from 'ioredis';

/**
 * Unified Presence & Room State Store.
 * Uses Redis (with native PEXPIRE TTL + Pub/Sub) when REDIS_URL is configured,
 * or a drop-in in-memory TTL store with identical semantics for standalone runs.
 */
export function createPresenceStore({ redisUrl = '', presenceTtlMs = 30_000 } = {}) {
  const useRedis = Boolean(redisUrl);
  const emitter = new EventEmitter();

  let redis = null;
  let pub = null;
  let sub = null;

  // In-memory fallback structures
  const memStates = new Map(); // roomId -> stateObj
  const memRoomMembers = new Map(); // roomId -> Map<userId, { data, expiresAt }>
  const memMessages = new Map(); // roomId -> Array<msg>

  async function init() {
    if (!useRedis) return;
    redis = new Redis(redisUrl);
    pub = new Redis(redisUrl);
    sub = new Redis(redisUrl);
    sub.on('message', (channel, message) => {
      try {
        emitter.emit(channel, JSON.parse(message));
      } catch {
        // Ignore malformed pub/sub frames
      }
    });
  }

  async function close() {
    if (redis) await redis.quit();
    if (pub) await pub.quit();
    if (sub) await sub.quit();
  }

  async function subscribe(channel, handler) {
    emitter.on(channel, handler);
    if (useRedis && sub) {
      await sub.subscribe(channel);
    }
  }

  async function publish(channel, payload) {
    if (useRedis && pub) {
      await pub.publish(channel, JSON.stringify(payload));
    } else {
      emitter.emit(channel, payload);
    }
  }

  // --- Room Timer State ---
  async function getRoomState(roomId) {
    if (useRedis) {
      const raw = await redis.get(`room:${roomId}:state`);
      return raw ? JSON.parse(raw) : null;
    }
    return memStates.get(roomId) || null;
  }

  async function setRoomState(roomId, state) {
    if (useRedis) {
      await redis.set(`room:${roomId}:state`, JSON.stringify(state));
    } else {
      memStates.set(roomId, state);
    }
    return state;
  }

  // --- Presence Members with Short TTL (~30s) ---
  async function upsertMember(roomId, member, now = Date.now()) {
    const record = {
      ...member,
      lastSeenAt: now,
    };

    if (useRedis) {
      const key = `room:${roomId}:member:${member.userId}`;
      await redis
        .multi()
        .set(key, JSON.stringify(record), 'PX', presenceTtlMs)
        .sadd(`room:${roomId}:members`, member.userId)
        .exec();
    } else {
      if (!memRoomMembers.has(roomId)) {
        memRoomMembers.set(roomId, new Map());
      }
      memRoomMembers.get(roomId).set(member.userId, {
        data: record,
        expiresAt: now + presenceTtlMs,
      });
    }
    return record;
  }

  async function getMember(roomId, userId, now = Date.now()) {
    if (useRedis) {
      const raw = await redis.get(`room:${roomId}:member:${userId}`);
      return raw ? JSON.parse(raw) : null;
    }
    const roomMap = memRoomMembers.get(roomId);
    if (!roomMap) return null;
    const entry = roomMap.get(userId);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      roomMap.delete(userId);
      return null;
    }
    return entry.data;
  }

  async function refreshMemberTTL(roomId, userId, now = Date.now()) {
    if (useRedis) {
      const key = `room:${roomId}:member:${userId}`;
      const raw = await redis.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      parsed.lastSeenAt = now;
      await redis.set(key, JSON.stringify(parsed), 'PX', presenceTtlMs);
      return parsed;
    }
    const roomMap = memRoomMembers.get(roomId);
    if (!roomMap) return null;
    const entry = roomMap.get(userId);
    if (!entry || entry.expiresAt <= now) {
      roomMap.delete(userId);
      return null;
    }
    entry.data.lastSeenAt = now;
    entry.expiresAt = now + presenceTtlMs;
    return entry.data;
  }

  async function removeMember(roomId, userId) {
    if (useRedis) {
      await redis
        .multi()
        .del(`room:${roomId}:member:${userId}`)
        .srem(`room:${roomId}:members`, userId)
        .exec();
    } else {
      memRoomMembers.get(roomId)?.delete(userId);
    }
  }

  async function listMembers(roomId, now = Date.now()) {
    if (useRedis) {
      const userIds = await redis.smembers(`room:${roomId}:members`);
      if (userIds.length === 0) return [];
      const keys = userIds.map((uid) => `room:${roomId}:member:${uid}`);
      const values = await redis.mget(keys);
      const active = [];
      const expired = [];
      userIds.forEach((uid, idx) => {
        if (values[idx]) {
          active.push(JSON.parse(values[idx]));
        } else {
          expired.push(uid);
        }
      });
      if (expired.length > 0) {
        await redis.srem(`room:${roomId}:members`, ...expired);
      }
      return active.sort((a, b) => a.joinedAt - b.joinedAt);
    }

    const roomMap = memRoomMembers.get(roomId);
    if (!roomMap) return [];
    const active = [];
    for (const [uid, entry] of roomMap.entries()) {
      if (entry.expiresAt <= now) {
        roomMap.delete(uid);
      } else {
        active.push(entry.data);
      }
    }
    return active.sort((a, b) => a.joinedAt - b.joinedAt);
  }

  async function sweepExpiredMembers(roomId, now = Date.now()) {
    if (useRedis) {
      const userIds = await redis.smembers(`room:${roomId}:members`);
      if (userIds.length === 0) return [];
      const keys = userIds.map((uid) => `room:${roomId}:member:${uid}`);
      const values = await redis.mget(keys);
      const expired = [];
      userIds.forEach((uid, idx) => {
        if (!values[idx]) expired.push(uid);
      });
      if (expired.length > 0) {
        await redis.srem(`room:${roomId}:members`, ...expired);
      }
      return expired;
    }

    const roomMap = memRoomMembers.get(roomId);
    if (!roomMap) return [];
    const expired = [];
    for (const [uid, entry] of roomMap.entries()) {
      if (entry.expiresAt <= now) {
        roomMap.delete(uid);
        expired.push(uid);
      }
    }
    return expired;
  }

  // --- Ephemeral Break Chat Messages ---
  async function addBreakMessage(roomId, message) {
    if (useRedis) {
      const key = `room:${roomId}:messages`;
      await redis.rpush(key, JSON.stringify(message));
      await redis.ltrim(key, -50, -1);
      await redis.pexpire(key, 15 * 60_000);
    } else {
      const list = memMessages.get(roomId) || [];
      list.push(message);
      if (list.length > 50) list.shift();
      memMessages.set(roomId, list);
    }
  }

  async function upsertBreakCheckinLog(roomId, message) {
    if (useRedis) {
      const key = `room:${roomId}:messages`;
      const items = await redis.lrange(key, 0, -1);
      const idx = items.findIndex((raw) => {
        try {
          const parsed = JSON.parse(raw);
          return parsed.type === 'checkin_log' && parsed.userId === message.userId;
        } catch {
          return false;
        }
      });
      if (idx !== -1) {
        await redis.lset(key, idx, JSON.stringify(message));
        await redis.pexpire(key, 15 * 60_000);
      } else {
        await addBreakMessage(roomId, message);
      }
      return;
    }

    const list = memMessages.get(roomId) || [];
    const idx = list.findIndex((m) => m.type === 'checkin_log' && m.userId === message.userId);
    if (idx !== -1) {
      list[idx] = message;
    } else {
      list.push(message);
      if (list.length > 50) list.shift();
    }
    memMessages.set(roomId, list);
  }

  async function getBreakMessages(roomId) {
    if (useRedis) {
      const items = await redis.lrange(`room:${roomId}:messages`, 0, -1);
      return items.map((i) => JSON.parse(i));
    }
    return [...(memMessages.get(roomId) || [])];
  }

  async function clearBreakMessages(roomId) {
    if (useRedis) {
      await redis.del(`room:${roomId}:messages`);
    } else {
      memMessages.delete(roomId);
    }
  }

  return {
    backend: useRedis ? 'redis' : 'memory-ttl',
    presenceTtlMs,
    init,
    close,
    subscribe,
    publish,
    getRoomState,
    setRoomState,
    upsertMember,
    getMember,
    refreshMemberTTL,
    removeMember,
    listMembers,
    sweepExpiredMembers,
    addBreakMessage,
    upsertBreakCheckinLog,
    getBreakMessages,
    clearBreakMessages,
  };
}
