import test from 'node:test';
import assert from 'node:assert/strict';
import { io as ioClient } from 'socket.io-client';
import { createAppServer } from '../src/server.js';

function extractSessionCookie(res) {
  const raw = res.headers.get('set-cookie') || '';
  const match = raw.match(/sdw_session=[^;]+/);
  assert.ok(match, 'Expected HttpOnly sdw_session cookie');
  assert.ok(raw.toLowerCase().includes('httponly'), 'Expected HttpOnly flag on session cookie');
  return match[0];
}

test('Auth, guest-to-account migration, Socket.io session verification, and 403 chat lock', async () => {
  const srv = await createAppServer({
    port: 0,
    sqlitePath: ':memory:',
    redisUrl: '',
    presenceTtlMs: 30_000,
  });

  await new Promise((resolve) => srv.httpServer.listen(0, resolve));
  const { port } = srv.httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated protected endpoints return 401
    const unauthRoom = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Unauthorized Room' }),
    });
    assert.equal(unauthRoom.status, 401);

    const unauthProfile = await fetch(`${baseUrl}/api/profile`);
    assert.equal(unauthProfile.status, 401);

    // 2. Guest-first flow issues HttpOnly cookie
    const guestRes = await fetch(`${baseUrl}/api/auth/guest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(guestRes.status, 201);
    const guestCookie = extractSessionCookie(guestRes);
    const guestData = await guestRes.json();
    assert.equal(guestData.user.is_guest, true);

    // 3. Create private room with verified guest session
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
      body: JSON.stringify({
        name: 'Private Systems Lab',
        focusMins: 50,
        breakMins: 5,
        isPrivate: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.room.is_private, true);

    // 4. Connect Socket.io with guest cookie, join room, verify 403 chat lock in FOCUS
    const client = ioClient(baseUrl, {
      transports: ['websocket'],
      extraHeaders: { cookie: guestCookie },
    });
    await new Promise((resolve) => client.on('connect', resolve));

    const joinAck = await new Promise((resolve) => {
      client.emit(
        'join_room',
        { slug: created.room.slug, goalText: 'Write Raft log tests' },
        resolve
      );
    });
    assert.equal(joinAck.ok, true);
    assert.equal(joinAck.state.phase, 'FOCUS');

    const chatAck = await new Promise((resolve) => {
      client.emit('send_message', { text: 'Trying to bypass UI' }, resolve);
    });
    assert.equal(chatAck.ok, false);
    assert.equal(chatAck.status, 403);
    assert.equal(chatAck.code, 'CHAT_LOCKED');

    // REST fallback also enforces 403
    const restMsgRes = await fetch(`${baseUrl}/api/rooms/${created.room.slug}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
      body: JSON.stringify({ text: 'Bypass via REST' }),
    });
    assert.equal(restMsgRes.status, 403);

    // 5. Dev Skip Phase -> BREAK, submit check-in as Guest -> 1 logged block
    const breakPromise = new Promise((resolve) => client.once('phase_change', resolve));
    const skipAck = await new Promise((resolve) => client.emit('skip_phase', resolve));
    assert.equal(skipAck.ok, true);
    const breakState = await breakPromise;
    assert.equal(breakState.phase, 'BREAK');

    const chatLogPromise = new Promise((resolve) => client.once('chat_message', resolve));
    const checkinAck = await new Promise((resolve) => {
      client.emit('submit_checkin', { status: 'done' }, resolve);
    });
    assert.equal(checkinAck.ok, true);
    const chatLog = await chatLogPromise;
    assert.equal(chatLog.type, 'checkin_log');

    client.disconnect();

    // 6. Register authenticated account while holding Guest cookie -> migrates guest logs & streak
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
      body: JSON.stringify({
        username: 'maya_eng',
        email: 'maya@example.com',
        password: 'supersecurepassword',
      }),
    });
    assert.equal(regRes.status, 201);
    const authCookie = extractSessionCookie(regRes);
    const regData = await regRes.json();
    assert.equal(regData.user.is_guest, false);
    assert.equal(regData.user.username, 'maya_eng');
    assert.equal(regData.user.current_streak, 1);

    // Verify migrated block shows up on authenticated /api/profile
    const profileRes = await fetch(`${baseUrl}/api/profile`, {
      headers: { Cookie: authCookie },
    });
    assert.equal(profileRes.status, 200);
    const profile = await profileRes.json();
    assert.equal(profile.stats.totalSessions, 1);
    assert.equal(profile.stats.currentStreak, 1);

    // 7. Login rejects invalid password with 401 and accepts valid password
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'maya@example.com', password: 'wrongpassword' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'maya@example.com', password: 'supersecurepassword' }),
    });
    assert.equal(goodLogin.status, 200);
    const loginData = await goodLogin.json();
    assert.equal(loginData.user.username, 'maya_eng');
  } finally {
    await new Promise((resolve) => srv.httpServer.close(() => resolve()));
    await srv.shutdown();
  }
});
