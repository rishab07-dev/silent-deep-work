import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db/index.js';
import { seedDefaultRooms } from '../src/db/seed.js';
import { createPresenceStore } from '../src/state/presenceStore.js';
import { createRoomEngine } from '../src/state/roomEngine.js';

test('roomEngine enforces goal commitment, server-authoritative timer transitions, 403 chat lock, and 30s ghost cleanup', async () => {
  const db = createDatabase({ sqlitePath: ':memory:' });
  await db.init();
  await seedDefaultRooms(db);

  const store = createPresenceStore({ presenceTtlMs: 30_000 });
  await store.init();

  const engine = createRoomEngine({ db, store, cleanupSweepMs: 5_000 });
  const room = await db.getRoomBySlug('dsa-grind');
  const user = await db.getOrCreateUser('alex_dev');

  const t0 = 1_700_000_000_000;

  // 1. Must commit a goal before entering
  const badJoin = await engine.joinRoom({ room, user, goalText: '   ', now: t0 });
  assert.equal(badJoin.ok, false);
  assert.equal(badJoin.status, 400);
  assert.equal(badJoin.code, 'GOAL_REQUIRED');

  // 2. Valid join starts FOCUS phase
  const joined = await engine.joinRoom({ room, user, goalText: 'Solve 2 graph problems', now: t0 });
  assert.equal(joined.ok, true);
  assert.equal(joined.state.phase, 'FOCUS');
  assert.equal(joined.state.phaseEndsAt, t0 + 25 * 60_000);

  // 3. Backend-enforced 403 chat lock during FOCUS
  const blockedChat = await engine.handleSendMessage({
    roomId: room.id,
    userId: user.id,
    text: 'Anyone here?',
    now: t0 + 5_000,
  });
  assert.equal(blockedChat.ok, false);
  assert.equal(blockedChat.status, 403);
  assert.equal(blockedChat.code, 'CHAT_LOCKED');

  // 4. Heartbeat refreshes 30s TTL; without heartbeat user is dropped as ghost
  const hbOk = await engine.heartbeat({ roomId: room.id, userId: user.id, now: t0 + 20_000 });
  assert.equal(hbOk.ok, true);

  // At t0 + 35_000 (15s after heartbeat), user is still alive
  const noDropsYet = await engine.sweepGhostMembers(t0 + 35_000);
  assert.equal(noDropsYet.length, 0);

  // At t0 + 51_000 (31s after last heartbeat), user is swept as ghost
  const dropped = await engine.sweepGhostMembers(t0 + 51_000);
  assert.equal(dropped.length, 1);
  assert.deepEqual(dropped[0].expiredUserIds, [user.id]);

  // Rejoin and keep heartbeat active up to end of FOCUS block
  const focusEnd = t0 + 25 * 60_000;
  await engine.joinRoom({ room, user, goalText: 'Solve 2 graph problems', now: focusEnd - 10_000 });
  await engine.heartbeat({ roomId: room.id, userId: user.id, now: focusEnd - 5_000 });

  // 5. Server-authoritative transition FOCUS -> BREAK creates session & unlocks chat
  const toBreak = await engine.advanceRoomIfExpired(room, focusEnd);
  assert.equal(toBreak.transitioned, true);
  assert.equal(toBreak.state.phase, 'BREAK');
  assert.ok(toBreak.state.sessionId);

  const openChat = await engine.handleSendMessage({
    roomId: room.id,
    userId: user.id,
    text: 'Finished both BFS/DFS problems!',
    now: focusEnd + 1_000,
  });
  assert.equal(openChat.ok, true);
  assert.equal(openChat.message.text, 'Finished both BFS/DFS problems!');

  // 6. Check-in logs goal & updates streak and heatmap
  const checkin = await engine.handleSubmitCheckin({
    roomId: room.id,
    userId: user.id,
    status: 'done',
    now: focusEnd + 2_000,
  });
  assert.equal(checkin.ok, true);
  assert.equal(checkin.log.status, 'done');

  const profile = await db.getUserHeatmapAndStats('alex_dev');
  assert.equal(profile.stats.totalSessions, 1);
  assert.equal(profile.stats.doneCount, 1);

  // 7. Transition BREAK -> FOCUS clears break chat and re-locks room
  const breakEnd = toBreak.state.phaseEndsAt;
  const toFocus = await engine.advanceRoomIfExpired(room, breakEnd);
  assert.equal(toFocus.transitioned, true);
  assert.equal(toFocus.state.phase, 'FOCUS');
  assert.equal(toFocus.state.cycleNumber, 2);

  const msgsAfter = await store.getBreakMessages(room.id);
  assert.equal(msgsAfter.length, 0);

  await store.close();
  await db.close();
});
