import crypto from 'node:crypto';
import { SESSION_COOKIE_NAME, parseCookies } from '../auth/cookies.js';

export function registerSocketHandlers({ io, db, store, engine }) {
  // Forward engine-level transitions and ghost cleanups to room sockets
  engine.events.on('phase_change', (payload) => {
    io.to(`room:${payload.roomId}`).emit('phase_change', payload);
  });

  engine.events.on('ghosts_dropped', ({ roomId, members, expiredUserIds, serverNow }) => {
    io.to(`room:${roomId}`).emit('presence_update', {
      roomId,
      members,
      droppedUserIds: expiredUserIds,
      serverNow,
    });
  });

  io.on('connection', (socket) => {
    socket.data = {};

    async function resolveVerifiedUser() {
      const cookies = parseCookies(socket.request.headers.cookie || '');
      const token = cookies[SESSION_COOKIE_NAME] || '';
      if (!token) return null;
      return db.getUserBySessionToken(token);
    }

    socket.on('join_room', async (payload, ack) => {
      try {
        const { slug, goalText } = payload || {};
        if (!slug) {
          return ack?.({ ok: false, status: 400, error: 'Room slug is required.' });
        }

        const user = await resolveVerifiedUser();
        if (!user) {
          return ack?.({ ok: false, status: 401, error: 'Session required. Please refresh or sign in.' });
        }

        const room = await db.getRoomBySlug(slug);
        if (!room) {
          return ack?.({ ok: false, status: 404, error: 'Room not found.' });
        }

        const now = Date.now();
        const result = await engine.joinRoom({ room, user, goalText, now });
        if (!result.ok) {
          return ack?.(result);
        }

        // Leave previous room if switching
        if (socket.data.roomId && socket.data.roomId !== room.id) {
          socket.leave(`room:${socket.data.roomId}`);
        }

        socket.data = {
          userId: user.id,
          username: user.username,
          roomId: room.id,
          slug: room.slug,
        };
        socket.join(`room:${room.id}`);

        socket.to(`room:${room.id}`).emit('presence_update', {
          roomId: room.id,
          members: result.members,
          serverNow: now,
        });

        ack?.({
          ok: true,
          user,
          room: result.room,
          state: result.state,
          member: result.member,
          members: result.members,
          messages: result.messages,
        });
      } catch (err) {
        console.error('[socket.join_room]', err);
        ack?.({ ok: false, status: 500, error: 'Failed to join room.' });
      }
    });

    socket.on('heartbeat', async (ack) => {
      const { roomId, userId } = socket.data || {};
      if (!roomId || !userId) {
        return ack?.({ ok: false, status: 400, error: 'Not in a room.' });
      }
      const res = await engine.heartbeat({ roomId, userId, now: Date.now() });
      ack?.(res);
    });

    socket.on('update_goal', async (payload, ack) => {
      const { roomId, userId } = socket.data || {};
      if (!roomId || !userId) {
        return ack?.({ ok: false, status: 403, error: 'Not in a room.' });
      }
      const now = Date.now();
      const res = await engine.updateGoal({ roomId, userId, goalText: payload?.goalText, now });
      if (res.ok) {
        io.to(`room:${roomId}`).emit('presence_update', {
          roomId,
          members: res.members,
          serverNow: now,
        });
      }
      ack?.(res);
    });

    socket.on('send_message', async (payload, ack) => {
      const { roomId, userId } = socket.data || {};
      if (!roomId || !userId) {
        return ack?.({ ok: false, status: 403, code: 'NOT_IN_ROOM', error: 'Join a room first.' });
      }
      const res = await engine.handleSendMessage({
        roomId,
        userId,
        text: payload?.text,
        now: Date.now(),
      });
      if (!res.ok) {
        socket.emit('chat_error', { status: res.status, code: res.code, error: res.error });
        return ack?.(res);
      }

      io.to(`room:${roomId}`).emit('chat_message', res.message);
      ack?.({ ok: true, message: res.message });
    });

    socket.on('submit_checkin', async (payload, ack) => {
      const { roomId, userId } = socket.data || {};
      if (!roomId || !userId) {
        return ack?.({ ok: false, status: 403, error: 'Not in a room.' });
      }
      const now = Date.now();
      const res = await engine.handleSubmitCheckin({
        roomId,
        userId,
        status: payload?.status,
        now,
      });
      if (res.ok) {
        io.to(`room:${roomId}`).emit('presence_update', {
          roomId,
          members: res.members,
          serverNow: now,
        });

        const label =
          res.log.status === 'done'
            ? 'Done'
            : res.log.status === 'partial'
              ? 'Partial'
              : 'Blocked';
        const displayName = res.member.isGuest ? 'Guest' : res.member.username;
        const logMsg = {
          id: crypto.randomUUID(),
          roomId,
          userId: res.member.userId,
          username: displayName,
          isGuest: Boolean(res.member.isGuest),
          text: `marked their goal as ${label}`,
          type: 'checkin_log',
          status: res.log.status,
          createdAt: now,
        };
        await store.upsertBreakCheckinLog(roomId, logMsg);
        io.to(`room:${roomId}`).emit('chat_message', logMsg);
      }
      ack?.(res);
    });

    socket.on('skip_phase', async (ack) => {
      const host = String(socket.handshake.headers.host || '');
      const isDev =
        process.env.NODE_ENV !== 'production' ||
        host.startsWith('localhost') ||
        host.startsWith('127.0.0.1');
      if (!isDev) {
        return ack?.({ ok: false, status: 403, error: 'Skip Phase is only available in development.' });
      }
      const { roomId } = socket.data || {};
      if (!roomId) {
        return ack?.({ ok: false, status: 400, error: 'Not in a room.' });
      }
      const room = await db.getRoomById(roomId);
      if (!room) {
        return ack?.({ ok: false, status: 404, error: 'Room not found.' });
      }
      const res = await engine.forceAdvancePhase(room, Date.now());
      ack?.({ ok: true, state: res.state });
    });

    socket.on('leave_room', async (ack) => {
      const { roomId, userId } = socket.data || {};
      if (!roomId || !userId) {
        return ack?.({ ok: true });
      }
      const now = Date.now();
      const res = await engine.leaveRoom({ roomId, userId, now });
      socket.leave(`room:${roomId}`);
      socket.data = {};
      io.to(`room:${roomId}`).emit('presence_update', {
        roomId,
        members: res.members,
        serverNow: now,
      });
      ack?.({ ok: true });
    });
  });
}
