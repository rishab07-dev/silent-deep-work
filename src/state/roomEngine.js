import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_ROOMS } from '../db/seed.js';

const DEFAULT_SLUGS = new Set(DEFAULT_ROOMS.map((r) => r.slug));
const EMPTY_CUSTOM_ROOM_TTL_MS = 60 * 60_000; // 1 hour

const VALID_CHECKIN_STATUSES = new Set(['done', 'partial', 'missed', 'blocked']);

export function normalizeCheckinStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (!VALID_CHECKIN_STATUSES.has(s)) return null;
  return s === 'blocked' ? 'missed' : s;
}

/**
 * Server-Authoritative Room State Machine & Timer Engine.
 * Owns phase (FOCUS | BREAK), phaseEndsAt UTC ms, chat lock enforcement, and TTL ghost cleanup.
 */
export function createRoomEngine({ db, store, cleanupSweepMs = 5_000 }) {
  const events = new EventEmitter();
  const activeRooms = new Map(); // roomId -> room metadata
  const lastOccupiedAt = new Map(); // roomId -> timestamp ms

  let tickTimer = null;
  let sweepTimer = null;

  async function getOrInitRoomState(room, now = Date.now()) {
    activeRooms.set(room.id, room);
    let state = await store.getRoomState(room.id);
    if (!state) {
      const focusMs = room.focus_mins * 60_000;
      state = {
        roomId: room.id,
        slug: room.slug,
        phase: 'FOCUS',
        phaseStartedAt: now,
        phaseEndsAt: now + focusMs,
        sessionId: null,
        cycleNumber: 1,
      };
      await store.setRoomState(room.id, state);
    }
    return state;
  }

  async function advanceRoomIfExpired(room, now = Date.now()) {
    const state = await getOrInitRoomState(room, now);
    if (now < state.phaseEndsAt) {
      return { transitioned: false, state };
    }

    if (state.phase === 'FOCUS') {
      // Persist completed Pomodoro cycle
      const session = await db.createSession({
        roomId: room.id,
        startedAt: state.phaseStartedAt,
        endedAt: state.phaseEndsAt,
      });

      const breakMs = room.break_mins * 60_000;
      const nextState = {
        roomId: room.id,
        slug: room.slug,
        phase: 'BREAK',
        phaseStartedAt: now,
        phaseEndsAt: now + breakMs,
        sessionId: session.id,
        cycleNumber: state.cycleNumber,
      };
      await store.setRoomState(room.id, nextState);

      // Mark active members as awaiting check-in for this break
      const members = await store.listMembers(room.id, now);
      for (const m of members) {
        await store.upsertMember(room.id, { ...m, status: 'pending' }, now);
      }

      const payload = { ...nextState, serverNow: now };
      events.emit('phase_change', payload);
      return { transitioned: true, state: nextState };
    }

    // BREAK -> FOCUS: clear check-in chat and lock room again
    await store.clearBreakMessages(room.id);
    const focusMs = room.focus_mins * 60_000;
    const nextState = {
      roomId: room.id,
      slug: room.slug,
      phase: 'FOCUS',
      phaseStartedAt: now,
      phaseEndsAt: now + focusMs,
      sessionId: null,
      cycleNumber: state.cycleNumber + 1,
    };
    await store.setRoomState(room.id, nextState);

    const members = await store.listMembers(room.id, now);
    for (const m of members) {
      await store.upsertMember(room.id, { ...m, status: 'focusing' }, now);
    }

    const payload = { ...nextState, serverNow: now };
    events.emit('phase_change', payload);
    return { transitioned: true, state: nextState };
  }

  async function forceAdvancePhase(room, now = Date.now()) {
    const state = await getOrInitRoomState(room, now);
    await store.setRoomState(room.id, { ...state, phaseEndsAt: now });
    return advanceRoomIfExpired(room, now);
  }

  async function joinRoom({ room, user, goalText, now = Date.now() }) {
    const cleanGoal = String(goalText || '').trim().slice(0, 140);
    if (!cleanGoal) {
      return {
        ok: false,
        status: 400,
        code: 'GOAL_REQUIRED',
        error: 'You must commit to one specific goal before entering the room.',
      };
    }

    const state = await getOrInitRoomState(room, now);
    const existing = await store.getMember(room.id, user.id, now);

    const member = await store.upsertMember(
      room.id,
      {
        userId: user.id,
        username: user.username,
        isGuest: Boolean(user.is_guest),
        avatarUrl: user.avatar_url,
        currentStreak: user.current_streak || 0,
        goalText: cleanGoal,
        status: state.phase === 'FOCUS' ? 'focusing' : existing?.status || 'pending',
        joinedAt: existing?.joinedAt || now,
      },
      now
    );
    lastOccupiedAt.set(room.id, now);

    const members = await store.listMembers(room.id, now);
    const messages = state.phase === 'BREAK' ? await store.getBreakMessages(room.id) : [];

    return {
      ok: true,
      room,
      state: { ...state, serverNow: now },
      member,
      members,
      messages,
    };
  }

  async function updateGoal({ roomId, userId, goalText, now = Date.now() }) {
    const cleanGoal = String(goalText || '').trim().slice(0, 140);
    if (!cleanGoal) {
      return { ok: false, status: 400, code: 'GOAL_REQUIRED', error: 'Goal cannot be empty.' };
    }
    const existing = await store.getMember(roomId, userId, now);
    if (!existing) {
      return { ok: false, status: 403, code: 'NOT_IN_ROOM', error: 'Join the room first.' };
    }
    const updated = await store.upsertMember(roomId, { ...existing, goalText: cleanGoal }, now);
    const members = await store.listMembers(roomId, now);
    return { ok: true, member: updated, members };
  }

  async function heartbeat({ roomId, userId, now = Date.now() }) {
    const refreshed = await store.refreshMemberTTL(roomId, userId, now);
    if (!refreshed) {
      return { ok: false, status: 404, code: 'PRESENCE_EXPIRED', error: 'Presence expired; rejoin room.' };
    }
    return { ok: true, serverNow: now };
  }

  async function leaveRoom({ roomId, userId, now = Date.now() }) {
    await store.removeMember(roomId, userId);
    const members = await store.listMembers(roomId, now);
    return { ok: true, members };
  }

  /**
   * Backend-Enforced State Machine:
   * Rejects send_message with 403 whenever room phase is FOCUS.
   */
  async function handleSendMessage({ roomId, userId, text, now = Date.now() }) {
    const state = await store.getRoomState(roomId);
    if (!state) {
      return { ok: false, status: 404, code: 'ROOM_NOT_ACTIVE', error: 'Room is not active.' };
    }
    if (state.phase === 'FOCUS') {
      return {
        ok: false,
        status: 403,
        code: 'CHAT_LOCKED',
        error: 'Chat is locked at the server level during FOCUS blocks.',
      };
    }

    const member = await store.getMember(roomId, userId, now);
    if (!member) {
      return {
        ok: false,
        status: 403,
        code: 'NOT_IN_ROOM',
        error: 'Commit a goal and join the room before sending messages.',
      };
    }

    const cleanText = String(text || '').trim().slice(0, 280);
    if (!cleanText) {
      return { ok: false, status: 400, code: 'EMPTY_MESSAGE', error: 'Message cannot be empty.' };
    }

    const message = {
      id: crypto.randomUUID(),
      roomId,
      userId: member.userId,
      username: member.username,
      avatarUrl: member.avatarUrl,
      text: cleanText,
      createdAt: now,
    };

    await store.addBreakMessage(roomId, message);
    return { ok: true, message };
  }

  async function handleSubmitCheckin({ roomId, userId, status, now = Date.now() }) {
    const normalizedStatus = normalizeCheckinStatus(status);
    if (!normalizedStatus) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_STATUS',
        error: 'Status must be done, partial, or blocked/missed.',
      };
    }

    const state = await store.getRoomState(roomId);
    if (!state || state.phase !== 'BREAK' || !state.sessionId) {
      return {
        ok: false,
        status: 403,
        code: 'CHECKIN_NOT_OPEN',
        error: 'Check-ins are only accepted during the 5-minute break after a focus block.',
      };
    }

    const member = await store.getMember(roomId, userId, now);
    if (!member) {
      return { ok: false, status: 403, code: 'NOT_IN_ROOM', error: 'Not an active room member.' };
    }

    const { log, current_streak } = await db.upsertGoalLog({
      userId,
      sessionId: state.sessionId,
      goalText: member.goalText,
      status: normalizedStatus,
    });

    const updatedMember = await store.upsertMember(
      roomId,
      {
        ...member,
        status: normalizedStatus,
        currentStreak: current_streak,
      },
      now
    );

    const members = await store.listMembers(roomId, now);
    return {
      ok: true,
      log,
      currentStreak: current_streak,
      member: updatedMember,
      members,
    };
  }

  async function sweepGhostMembers(now = Date.now()) {
    const droppedByRoom = [];
    for (const [roomId] of activeRooms.entries()) {
      const expiredUserIds = await store.sweepExpiredMembers(roomId, now);
      if (expiredUserIds.length > 0) {
        const members = await store.listMembers(roomId, now);
        events.emit('ghosts_dropped', { roomId, expiredUserIds, members, serverNow: now });
        droppedByRoom.push({ roomId, expiredUserIds, members });
      }
    }

    // Auto-cleanup empty custom rooms after 1 hour of 0 users
    const allRooms = await db.listAllRooms();
    for (const room of allRooms) {
      if (DEFAULT_SLUGS.has(room.slug)) continue;
      const members = await store.listMembers(room.id, now);
      if (members.length > 0) {
        lastOccupiedAt.set(room.id, now);
        continue;
      }
      const lastActive = lastOccupiedAt.get(room.id) ?? new Date(room.created_at).getTime();
      if (now - lastActive >= EMPTY_CUSTOM_ROOM_TTL_MS) {
        await db.deleteRoomById(room.id);
        activeRooms.delete(room.id);
        lastOccupiedAt.delete(room.id);
      }
    }

    return droppedByRoom;
  }

  async function tick(now = Date.now()) {
    for (const room of activeRooms.values()) {
      await advanceRoomIfExpired(room, now);
    }
  }

  function start() {
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        tick(Date.now()).catch((err) => console.error('[roomEngine.tick]', err));
      }, 1000);
    }
    if (!sweepTimer) {
      sweepTimer = setInterval(() => {
        sweepGhostMembers(Date.now()).catch((err) => console.error('[roomEngine.sweep]', err));
      }, cleanupSweepMs);
    }
  }

  function stop() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  return {
    events,
    activeRooms,
    getOrInitRoomState,
    advanceRoomIfExpired,
    forceAdvancePhase,
    joinRoom,
    updateGoal,
    heartbeat,
    leaveRoom,
    handleSendMessage,
    handleSubmitCheckin,
    sweepGhostMembers,
    tick,
    start,
    stop,
  };
}
