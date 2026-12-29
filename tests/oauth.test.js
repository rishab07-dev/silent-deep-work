import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDatabase } from '../src/db/index.js';
import { seedDefaultRooms } from '../src/db/seed.js';
import { createPresenceStore } from '../src/state/presenceStore.js';
import { createRoomEngine } from '../src/state/roomEngine.js';
import { createApiRouter } from '../src/routes/api.js';

test('Google & GitHub OAuth 2.0 flow: state CSRF check, callback user linking, and guest migration', async () => {
  const db = createDatabase({ sqlitePath: ':memory:' });
  await db.init();
  await seedDefaultRooms(db);
  const store = createPresenceStore({ presenceTtlMs: 30_000 });
  await store.init();
  const engine = createRoomEngine({ db, store });

  // Mock fetch for Google & GitHub token + userinfo endpoints
  const mockFetch = async (url) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'g_tok_123' }), { status: 200 });
    }
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
      return new Response(
        JSON.stringify({
          id: 'google-uid-42',
          email: 'ada@example.com',
          name: 'Ada Lovelace',
          picture: 'https://example.com/ada.png',
        }),
        { status: 200 }
      );
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      return new Response(JSON.stringify({ access_token: 'gh_tok_456' }), { status: 200 });
    }
    if (url === 'https://api.github.com/user') {
      return new Response(
        JSON.stringify({
          id: 9001,
          login: 'ada_gh',
          name: 'Ada',
          avatar_url: 'https://example.com/ada_gh.png',
          email: null,
        }),
        { status: 200 }
      );
    }
    if (url === 'https://api.github.com/user/emails') {
      return new Response(
        JSON.stringify([{ email: 'ada@example.com', primary: true, verified: true }]),
        { status: 200 }
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      db,
      store,
      engine,
      cfg: {
        appBaseUrl: 'http://127.0.0.1',
        googleClientId: 'g-id',
        googleClientSecret: 'g-sec',
        githubClientId: 'gh-id',
        githubClientSecret: 'gh-sec',
      },
      fetchImpl: mockFetch,
    })
  );

  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Providers endpoint reports enabled providers
    const provRes = await fetch(`${baseUrl}/api/auth/providers`);
    assert.deepEqual(await provRes.json(), { google: true, github: true });

    // 2. Create a guest session with 1 completed block to test migration
    const guestRes = await fetch(`${baseUrl}/api/auth/guest`, { method: 'POST' });
    const guestCookie = guestRes.headers.get('set-cookie').match(/sdw_session=[^;]+/)[0];
    const guestUser = (await guestRes.json()).user;

    const room = await db.getRoomBySlug('dsa-grind');
    const sess = await db.createSession({
      roomId: room.id,
      startedAt: Date.now() - 25 * 60_000,
      endedAt: Date.now(),
    });
    await db.upsertGoalLog({
      userId: guestUser.id,
      sessionId: sess.id,
      goalText: 'Solve DP problem',
      status: 'done',
    });

    // 3. Initiate Google OAuth -> sets sdw_oauth_state cookie and redirects
    const googleInit = await fetch(`${baseUrl}/api/auth/google`, { redirect: 'manual' });
    assert.equal(googleInit.status, 302);
    const location = googleInit.headers.get('location');
    assert.ok(location.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'));
    const stateParam = new URL(location).searchParams.get('state');
    const stateCookie = googleInit.headers.get('set-cookie').match(/sdw_oauth_state=[^;]+/)[0];

    // 4. Mismatched state rejects with oauth_failed redirect
    const badCb = await fetch(`${baseUrl}/api/auth/google/callback?code=abc&state=wrong`, {
      headers: { Cookie: stateCookie },
      redirect: 'manual',
    });
    assert.equal(badCb.status, 302);
    assert.equal(badCb.headers.get('location'), '/?auth_error=oauth_failed');

    // 5. Valid Google callback migrates guest logs & issues sdw_session cookie
    const goodCb = await fetch(
      `${baseUrl}/api/auth/google/callback?code=valid_code&state=${stateParam}`,
      {
        headers: { Cookie: `${stateCookie}; ${guestCookie}` },
        redirect: 'manual',
      }
    );
    assert.equal(goodCb.status, 302);
    assert.equal(goodCb.headers.get('location'), '/');
    const setCookies = goodCb.headers.getSetCookie();
    const sessionCookie = setCookies.find((c) => c.startsWith('sdw_session=')).split(';')[0];

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: sessionCookie },
    });
    const me = (await meRes.json()).user;
    assert.equal(me.is_guest, false);
    assert.equal(me.email, 'ada@example.com');
    assert.equal(me.current_streak, 1);

    // 6. GitHub OAuth callback links to same email account
    const ghInit = await fetch(`${baseUrl}/api/auth/github`, { redirect: 'manual' });
    assert.equal(ghInit.status, 302);
    const ghState = new URL(ghInit.headers.get('location')).searchParams.get('state');
    const ghStateCookie = ghInit.headers.get('set-cookie').match(/sdw_oauth_state=[^;]+/)[0];

    const ghCb = await fetch(
      `${baseUrl}/api/auth/github/callback?code=gh_code&state=${ghState}`,
      {
        headers: { Cookie: ghStateCookie },
        redirect: 'manual',
      }
    );
    assert.equal(ghCb.status, 302);
    assert.equal(ghCb.headers.get('location'), '/');
    const ghSetCookies = ghCb.headers.getSetCookie();
    const ghSessionCookie = ghSetCookies.find((c) => c.startsWith('sdw_session=')).split(';')[0];

    const ghMe = (await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: ghSessionCookie } })).json()).user;
    assert.equal(ghMe.id, me.id);
    assert.equal(ghMe.email, 'ada@example.com');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await store.close();
    await db.close();
  }
});
