import crypto from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import {
  SESSION_COOKIE_NAME,
  OAUTH_STATE_COOKIE_NAME,
  parseCookies,
  setSessionCookie,
  clearSessionCookie,
  setOAuthStateCookie,
  clearOAuthStateCookie,
} from '../auth/cookies.js';

function slugify(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
}

export function createApiRouter({ db, store, engine, cfg = {}, fetchImpl = fetch }) {
  const router = express.Router();
  const hasGoogle = Boolean(cfg.googleClientId && cfg.googleClientSecret);
  const hasGithub = Boolean(cfg.githubClientId && cfg.githubClientSecret);
  const appBaseUrl = (cfg.appBaseUrl || 'http://localhost:3000').replace(/\/+$/, '');

  // Attach verified server-side session user from HttpOnly cookie
  router.use(async (req, _res, next) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE_NAME] || '';
      req.authToken = token;
      req.authUser = token ? await db.getUserBySessionToken(token) : null;
      next();
    } catch (err) {
      next(err);
    }
  });

  function requireAuth(req, res, next) {
    if (!req.authUser) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    next();
  }

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      db: db.engine,
      store: store.backend,
      serverNow: Date.now(),
    });
  });

  router.get('/auth/providers', (_req, res) => {
    res.json({
      google: hasGoogle,
      github: hasGithub,
    });
  });

  router.get('/auth/me', (req, res) => {
    res.json({ user: req.authUser, serverNow: Date.now() });
  });

  async function completeOAuthLogin(req, res, profile) {
    const user = await db.findOrCreateOAuthUser(profile);
    if (req.authUser?.is_guest && req.authUser.id !== user.id) {
      await db.migrateGuestLogs(req.authUser.id, user.id);
      await db.deleteAuthSession(req.authToken);
    }
    const token = await db.createAuthSession(user.id);
    setSessionCookie(res, token);
    clearOAuthStateCookie(res);
    return res.redirect('/');
  }

  router.get('/auth/google', (req, res) => {
    if (!hasGoogle) {
      return res.redirect('/?auth_error=oauth_unconfigured');
    }
    const state = crypto.randomBytes(24).toString('hex');
    setOAuthStateCookie(res, state);
    const params = new URLSearchParams({
      client_id: cfg.googleClientId,
      redirect_uri: `${appBaseUrl}/api/auth/google/callback`,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    });
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });

  router.get('/auth/google/callback', async (req, res) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const expectedState = cookies[OAUTH_STATE_COOKIE_NAME];
      const { code, state, error } = req.query;

      if (error || !code || !state || !expectedState || state !== expectedState) {
        console.error('Google OAuth callback failed: state/code check', {
          error,
          hasCode: Boolean(code),
          hasState: Boolean(state),
          hasExpectedState: Boolean(expectedState),
          stateMatch: state === expectedState,
        });
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }

      const tokenRes = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: String(code),
          client_id: cfg.googleClientId,
          client_secret: cfg.googleClientSecret,
          redirect_uri: `${appBaseUrl}/api/auth/google/callback`,
          grant_type: 'authorization_code',
        }),
      });
      if (!tokenRes.ok) {
        const errBody = await tokenRes.text().catch(() => '');
        console.error('Google OAuth callback failed: token exchange', tokenRes.status, errBody);
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }
      const tokenData = await tokenRes.json();

      const userRes = await fetchImpl('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (!userRes.ok) {
        const errBody = await userRes.text().catch(() => '');
        console.error('Google OAuth callback failed: userinfo', userRes.status, errBody);
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }
      const profile = await userRes.json();
      if (!profile.id || !profile.email) {
        console.error('Google OAuth callback failed: missing id or email in profile');
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }

      return await completeOAuthLogin(req, res, {
        provider: 'google',
        oauthId: profile.id,
        email: profile.email,
        displayName: profile.name || profile.email.split('@')[0],
        avatarUrl: profile.picture || null,
      });
    } catch (err) {
      console.error('Google OAuth callback failed:', err);
      clearOAuthStateCookie(res);
      return res.redirect('/?auth_error=oauth_failed');
    }
  });

  router.get('/auth/github', (req, res) => {
    if (!hasGithub) {
      return res.redirect('/?auth_error=oauth_unconfigured');
    }
    const state = crypto.randomBytes(24).toString('hex');
    setOAuthStateCookie(res, state);
    const params = new URLSearchParams({
      client_id: cfg.githubClientId,
      redirect_uri: `${appBaseUrl}/api/auth/github/callback`,
      scope: 'read:user user:email',
      state,
    });
    res.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
  });

  router.get('/auth/github/callback', async (req, res) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const expectedState = cookies[OAUTH_STATE_COOKIE_NAME];
      const { code, state, error } = req.query;

      if (error || !code || !state || !expectedState || state !== expectedState) {
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }

      const tokenRes = await fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          client_id: cfg.githubClientId,
          client_secret: cfg.githubClientSecret,
          code: String(code),
          redirect_uri: `${appBaseUrl}/api/auth/github/callback`,
        }),
      });
      if (!tokenRes.ok) {
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) {
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }

      const ghHeaders = {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Silent-Deep-Work',
      };
      const userRes = await fetchImpl('https://api.github.com/user', { headers: ghHeaders });
      if (!userRes.ok) {
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }
      const ghUser = await userRes.json();

      let verifiedEmail = ghUser.email || null;
      if (!verifiedEmail) {
        const emailsRes = await fetchImpl('https://api.github.com/user/emails', { headers: ghHeaders });
        if (emailsRes.ok) {
          const emails = await emailsRes.json();
          const primary = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified);
          verifiedEmail = primary?.email || null;
        }
      }

      if (!ghUser.id) {
        clearOAuthStateCookie(res);
        return res.redirect('/?auth_error=oauth_failed');
      }

      return await completeOAuthLogin(req, res, {
        provider: 'github',
        oauthId: String(ghUser.id),
        email: verifiedEmail,
        displayName: ghUser.login || ghUser.name,
        avatarUrl: ghUser.avatar_url || null,
      });
    } catch {
      clearOAuthStateCookie(res);
      return res.redirect('/?auth_error=oauth_failed');
    }
  });

  router.post('/auth/guest', async (req, res, next) => {
    try {
      if (req.authUser) {
        return res.json({ user: req.authUser, serverNow: Date.now() });
      }
      const preferredName = String(req.body?.username || '').trim();
      const guest = await db.createGuestUser(preferredName);
      const token = await db.createAuthSession(guest.id);
      setSessionCookie(res, token);
      res.status(201).json({ user: guest, serverNow: Date.now() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/register', async (req, res, next) => {
    try {
      const username = String(req.body?.username || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (username.length < 2 || username.length > 32) {
        return res.status(400).json({ error: 'Handle must be 2–32 characters.' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
      }

      const existingEmail = await db.getUserWithHashByEmail(email);
      if (existingEmail) {
        return res.status(409).json({ error: 'Email already in use.' });
      }
      const existingUsername = await db.getUserByUsername(username);
      if (existingUsername && existingUsername.id !== req.authUser?.id) {
        return res.status(409).json({ error: 'Handle is already taken.' });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const newUser = await db.createAuthenticatedUser({ username, email, passwordHash });

      if (req.authUser?.is_guest) {
        await db.migrateGuestLogs(req.authUser.id, newUser.id);
        await db.deleteAuthSession(req.authToken);
      }

      const token = await db.createAuthSession(newUser.id);
      setSessionCookie(res, token);
      const freshUser = await db.getUserById(newUser.id);
      res.status(201).json({ user: freshUser, serverNow: Date.now() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/login', async (req, res, next) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }

      const userRow = await db.getUserWithHashByEmail(email);
      if (!userRow || !userRow.password_hash) {
        return res.status(401).json({ error: 'Invalid credentials.' });
      }

      const valid = await bcrypt.compare(password, userRow.password_hash);
      if (!valid) {
        return res.status(401).json({ error: 'Invalid credentials.' });
      }

      if (req.authUser?.is_guest) {
        await db.migrateGuestLogs(req.authUser.id, userRow.id);
        await db.deleteAuthSession(req.authToken);
      }

      const token = await db.createAuthSession(userRow.id);
      setSessionCookie(res, token);
      const freshUser = await db.getUserById(userRow.id);
      freshUser.current_streak = await db.recalculateStreak(freshUser.id);
      res.json({ user: freshUser, serverNow: Date.now() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/logout', async (req, res, next) => {
    try {
      if (req.authToken) {
        await db.deleteAuthSession(req.authToken);
      }
      clearSessionCookie(res);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/rooms', async (_req, res, next) => {
    try {
      const rooms = await db.listPublicRooms();
      const now = Date.now();
      const enriched = await Promise.all(
        rooms.map(async (room) => {
          const state = await engine.getOrInitRoomState(room, now);
          const members = await store.listMembers(room.id, now);
          return {
            ...room,
            phase: state.phase,
            phaseStartedAt: state.phaseStartedAt,
            phaseEndsAt: state.phaseEndsAt,
            activeCount: members.length,
          };
        })
      );
      res.json({ rooms: enriched, serverNow: now });
    } catch (err) {
      next(err);
    }
  });

  router.get('/rooms/:slug', async (req, res, next) => {
    try {
      const room = await db.getRoomBySlug(req.params.slug);
      if (!room) {
        return res.status(404).json({ error: 'Room not found.' });
      }
      const now = Date.now();
      const state = await engine.getOrInitRoomState(room, now);
      const members = await store.listMembers(room.id, now);
      res.json({
        room,
        state: { ...state, serverNow: now },
        activeCount: members.length,
        serverNow: now,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/rooms', requireAuth, async (req, res, next) => {
    try {
      const name = String(req.body?.name || '').trim().slice(0, 48);
      const description = String(req.body?.description || '').trim().slice(0, 140);
      const focusMins = Number(req.body?.focusMins) === 50 ? 50 : 25;
      const breakMins = Math.min(15, Math.max(1, Number(req.body?.breakMins) || 5));
      const isPrivate = Boolean(req.body?.isPrivate);

      if (!name || name.length < 2) {
        return res.status(400).json({ error: 'Room name must be at least 2 characters.' });
      }

      const baseSlug = slugify(name) || 'focus-room';
      const suffix = crypto.randomBytes(3).toString('hex');
      const slug = `${baseSlug}-${suffix}`;

      const room = await db.createRoom({
        slug,
        name,
        description: description || `${focusMins}m silent deep work • ${breakMins}m structured check-in`,
        focusMins,
        breakMins,
        isPrivate,
      });

      const state = await engine.getOrInitRoomState(room, Date.now());
      res.status(201).json({
        room,
        state,
        invitePath: `/?room=${encodeURIComponent(room.slug)}`,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/rooms/:slug/messages', requireAuth, async (req, res, next) => {
    try {
      const room = await db.getRoomBySlug(req.params.slug);
      if (!room) return res.status(404).json({ error: 'Room not found.' });

      const text = String(req.body?.text || '');
      const result = await engine.handleSendMessage({
        roomId: room.id,
        userId: req.authUser.id,
        text,
      });
      if (!result.ok) {
        return res.status(result.status || 403).json({ code: result.code, error: result.error });
      }
      res.status(201).json({ message: result.message });
    } catch (err) {
      next(err);
    }
  });

  router.get('/profile', requireAuth, async (req, res, next) => {
    try {
      const profile = await db.getUserHeatmapAndStats(req.authUser.username);
      if (!profile) {
        return res.status(404).json({ error: 'User not found.' });
      }
      res.json(profile);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
