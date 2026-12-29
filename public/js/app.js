import { createAmbientAudio } from './audio.js';
import { renderProfileModal } from './heatmap.js';

const audio = createAmbientAudio();
const socket = io();

const state = {
  user: null,
  room: null,
  roomState: null, // { phase, phaseStartedAt, phaseEndsAt, sessionId, cycleNumber }
  members: [],
  messages: [],
  clockOffsetMs: 0, // serverNow - Date.now()
  selectedRoomSlug: null,
  lobbyRooms: [],
  pendingJoinSlug: null,
  timerInterval: null,
  heartbeatInterval: null,
  lobbyPollInterval: null,
};

// --- DOM References ---
const lobbyView = document.getElementById('lobbyView');
const roomView = document.getElementById('roomView');
const journalView = document.getElementById('journalView');
const roomsGrid = document.getElementById('roomsGrid');
const guestNavGroup = document.getElementById('guestNavGroup');
const guestStatsBtn = document.getElementById('guestStatsBtn');
const guestStreak = document.getElementById('guestStreak');
const signInBtn = document.getElementById('signInBtn');
const userMenuWrapper = document.getElementById('userMenuWrapper');
const userMenuBtn = document.getElementById('userMenuBtn');
const userDropdownMenu = document.getElementById('userDropdownMenu');
const menuProofBtn = document.getElementById('menuProofBtn');
const menuSignOutBtn = document.getElementById('menuSignOutBtn');
const leaveRoomBtn = document.getElementById('leaveRoomBtn');
const topUsername = document.getElementById('topUsername');
const topStreak = document.getElementById('topStreak');

const authModal = document.getElementById('authModal');
const authForm = document.getElementById('authForm');
const authTabLogin = document.getElementById('authTabLogin');
const authTabRegister = document.getElementById('authTabRegister');
const authHandleGroup = document.getElementById('authHandleGroup');
const authHandle = document.getElementById('authHandle');
const authEmail = document.getElementById('authEmail');
const authPassword = document.getElementById('authPassword');
const authError = document.getElementById('authError');
const submitAuthBtn = document.getElementById('submitAuthBtn');
let authMode = 'login'; // 'login' | 'register'
const heroFeaturedTimer = document.getElementById('heroFeaturedTimer');
const heroFeaturedRoom = document.getElementById('heroFeaturedRoom');
const heroActiveTotal = document.getElementById('heroActiveTotal');
const heroQuickJoinBtn = document.getElementById('heroQuickJoinBtn');

const goalModal = document.getElementById('goalModal');
const goalModalForm = document.getElementById('goalModalForm');
const goalModalTitle = document.getElementById('goalModalTitle');
const goalModalSubtitle = document.getElementById('goalModalSubtitle');
const goalModalHandleGroup = document.getElementById('goalModalHandleGroup');
const goalModalHandle = document.getElementById('goalModalHandle');
const goalModalInputLabel = document.getElementById('goalModalInputLabel');
const goalModalInput = document.getElementById('goalModalInput');
const goalModalError = document.getElementById('goalModalError');
const saveGoalModalBtn = document.getElementById('saveGoalModalBtn');
let goalModalResolver = null;

const createRoomModal = document.getElementById('createRoomModal');
const createRoomForm = document.getElementById('createRoomForm');
const themeToggleBtn = document.getElementById('themeToggleBtn');

const timerDisplay = document.getElementById('timerDisplay');
const timerLabel = document.getElementById('timerLabel');
const timerProgressBar = document.getElementById('timerProgressBar');
const ambientVolume = document.getElementById('ambientVolume');
const volumeReadout = document.getElementById('volumeReadout');
const muteToggleBtn = document.getElementById('muteToggleBtn');
const phaseBadge = document.getElementById('phaseBadge');
const checkinBanner = document.getElementById('checkinBanner');
const checkinGoalPreview = document.getElementById('checkinGoalPreview');
const deskGrid = document.getElementById('deskGrid');
const memberCount = document.getElementById('memberCount');

const chatStatusText = document.getElementById('chatStatusText');
const chatLockIcon = document.getElementById('chatLockIcon');
const chatMessages = document.getElementById('chatMessages');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const chatSendBtn = document.getElementById('chatSendBtn');

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#F04418" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg><span>${escapeHtml(msg)}</span>`;
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

function getTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function updateFavicon(phase) {
  const link = document.getElementById('dynamic-favicon');
  if (!link) return;
  const isDark = getTheme() === 'dark';
  const bg = isDark ? '#191A18' : '#F3F0E8';
  const stroke = isDark ? '#41413B' : '#DCD5C8';
  const color = phase === 'BREAK' ? '#D97706' : '#E05A36';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="2" y="2" width="60" height="60" rx="10" fill="${bg}" stroke="${stroke}" stroke-width="2"/><path fill="${color}" d="M22 14h24v8H26v7h16l4 4v13l-4 4H18v-8h20v-7H22l-4-4V18l4-4z"/></svg>`;
  link.href = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

themeToggleBtn?.addEventListener('click', () => {
  const next = getTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('sdw_theme', next);
  updateFavicon(state.roomState?.phase || 'FOCUS');
  if (state.lobbyRooms.length) updateHeroCard(state.lobbyRooms);
  if (state.roomState) renderPhaseUI();
});

function updateClockOffset(serverNow) {
  if (!serverNow) return;
  state.clockOffsetMs = serverNow - Date.now();
}

function formatMMSS(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function renderTopUser() {
  if (!state.user || state.user.is_guest) {
    userMenuWrapper.classList.add('hidden');
    userDropdownMenu.classList.add('hidden');
    guestNavGroup.classList.remove('hidden');
    guestStreak.textContent = `${state.user?.current_streak || 0}d`;
    return;
  }
  guestNavGroup.classList.add('hidden');
  topUsername.textContent = state.user.username;
  topStreak.textContent = `${state.user.current_streak || 0}d`;
  userMenuWrapper.classList.remove('hidden');
}

async function ensureGuestSession() {
  if (state.user) return state.user;
  const res = await fetch('/api/auth/guest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (res.ok) {
    const data = await res.json();
    state.user = data.user;
    renderTopUser();
    reconnectSocketWithSession();
  }
  return state.user;
}

function reconnectSocketWithSession() {
  if (socket.connected) {
    socket.disconnect();
  }
  socket.connect();
}

// --- LOBBY ---
async function loadLobby() {
  const res = await fetch('/api/rooms');
  const data = await res.json();
  updateClockOffset(data.serverNow);
  const rooms = data.rooms || [];
  state.lobbyRooms = rooms;
  if (!state.selectedRoomSlug && rooms.length) {
    state.selectedRoomSlug = rooms[0].slug;
  }
  renderRooms(rooms);
  updateHeroCard(rooms);
}

function getRoomCategoryIcon(slug) {
  const s = String(slug || '').toLowerCase();
  if (s.includes('dsa') || s.includes('coding')) {
    return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;
  }
  if (s.includes('exam') || s.includes('reading')) {
    return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>`;
  }
  if (s.includes('thesis') || s.includes('writing')) {
    return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/></svg>`;
  }
  if (s.includes('indie') || s.includes('product')) {
    return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>`;
  }
  return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/></svg>`;
}

function updateHeroCard(rooms) {
  if (!rooms.length) return;
  const idx = Math.max(0, rooms.findIndex((r) => r.slug === state.selectedRoomSlug));
  const featured = rooms[idx] || rooms[0];
  const serverNow = Date.now() + state.clockOffsetMs;
  const remMs = Math.max(0, featured.phaseEndsAt - serverNow);
  const remSec = Math.ceil(remMs / 1000);
  const isFocus = featured.phase === 'FOCUS';
  const totalMs = Math.max(
    1,
    featured.phaseEndsAt - (featured.phaseStartedAt || featured.phaseEndsAt - (isFocus ? featured.focus_mins : featured.break_mins) * 60_000)
  );
  const elapsedPct = Math.max(2, Math.min(100, ((totalMs - remMs) / totalMs) * 100));

  const isDark = getTheme() === 'dark';
  const focusAccent = isDark ? '#D27A50' : '#B84C2B';
  const breakAccent = isDark ? '#D97706' : '#A16207';

  heroFeaturedTimer.textContent = formatMMSS(remSec);
  const phaseLabel = document.getElementById('heroPhaseLabel');
  if (phaseLabel) phaseLabel.textContent = isFocus ? 'Focus' : 'Check-in';
  const phaseDot = document.getElementById('heroPhaseDot');
  if (phaseDot) phaseDot.style.background = isFocus ? focusAccent : breakAccent;
  const rulerFill = document.getElementById('heroRulerFill');
  if (rulerFill) {
    rulerFill.style.width = `${elapsedPct.toFixed(1)}%`;
    rulerFill.style.background = isFocus ? focusAccent : breakAccent;
  }
  heroFeaturedRoom.textContent = featured.name;
  const descEl = document.getElementById('heroFeaturedDesc');
  if (descEl) descEl.textContent = featured.description;
  const cycleEl = document.getElementById('heroCycleLabel');
  if (cycleEl) cycleEl.textContent = `${featured.focus_mins}m / ${featured.break_mins}m`;
  const activeCount = featured.activeCount || 0;
  heroActiveTotal.textContent = activeCount > 0 ? `${activeCount} seated` : '';
  heroQuickJoinBtn.dataset.slug = featured.slug;
}

function renderRooms(rooms) {
  if (!rooms.length) {
    roomsGrid.innerHTML = '<div class="empty-state">No public study rooms yet. Create one to begin a silent block.</div>';
    return;
  }
  const serverNow = Date.now() + state.clockOffsetMs;

  roomsGrid.innerHTML = rooms
    .map((r) => {
      const remMs = Math.max(0, r.phaseEndsAt - serverNow);
      const remSec = Math.ceil(remMs / 1000);
      const isFocus = r.phase === 'FOCUS';
      const totalMs = Math.max(
        1,
        r.phaseEndsAt - (r.phaseStartedAt || r.phaseEndsAt - (isFocus ? r.focus_mins : r.break_mins) * 60_000)
      );
      const elapsedPct = Math.max(2, Math.min(100, ((totalMs - remMs) / totalMs) * 100));
      const isTuned = r.slug === state.selectedRoomSlug;
      const count = r.activeCount || 0;
      const occupancyHtml =
        count > 0
          ? `<span class="catalogue-occupancy is-active"><span class="accent-dot"></span> ${count} active</span>`
          : `<span class="catalogue-occupancy">0 active</span>`;

      return `
        <div class="catalogue-row ${isTuned ? 'is-tuned' : ''}" data-slug="${escapeHtml(r.slug)}" role="listitem" tabindex="0">
          <span class="catalogue-icon">${getRoomCategoryIcon(r.slug)}</span>
          <div class="catalogue-main">
            <h3 class="catalogue-title">${escapeHtml(r.name)}</h3>
            <p class="catalogue-desc">${escapeHtml(r.description)}</p>
          </div>
          ${occupancyHtml}
          <span class="catalogue-meta">${r.focus_mins}/${r.break_mins}</span>
          <span class="catalogue-timer">${formatMMSS(remSec)}</span>
          <button class="catalogue-action" type="button" data-enter-slug="${escapeHtml(r.slug)}">Enter &rarr;</button>
          <div class="ledger-progress-line" style="width:${elapsedPct.toFixed(1)}%"></div>
        </div>
      `;
    })
    .join('');

  roomsGrid.querySelectorAll('.catalogue-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-enter-slug]')) {
        openCommitModal(row.dataset.slug);
        return;
      }
      state.selectedRoomSlug = row.dataset.slug;
      renderRooms(state.lobbyRooms);
      updateHeroCard(state.lobbyRooms);
    });
    row.addEventListener('dblclick', () => openCommitModal(row.dataset.slug));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openCommitModal(row.dataset.slug);
      }
    });
  });
}

function closeGoalModal(result = null) {
  goalModal.classList.add('hidden');
  goalModalError.classList.add('hidden');
  if (goalModalResolver) {
    const resolve = goalModalResolver;
    goalModalResolver = null;
    resolve(result);
  }
}

function openGoalModal({
  title = 'Update Block Goal',
  subtitle = 'One concrete target for this focus session.',
  label = 'Goal',
  placeholder = 'e.g. Solve 2 graph problems',
  initialValue = '',
  submitText = 'Save Goal',
  requireHandle = false,
  initialHandle = '',
} = {}) {
  if (goalModalResolver) closeGoalModal(null);

  goalModalTitle.textContent = title;
  goalModalSubtitle.textContent = subtitle;
  goalModalInputLabel.textContent = label;
  goalModalInput.placeholder = placeholder;
  goalModalInput.value = initialValue;
  saveGoalModalBtn.textContent = submitText;
  goalModalError.classList.add('hidden');

  if (requireHandle) {
    goalModalHandleGroup.classList.remove('hidden');
    goalModalHandle.required = true;
    goalModalHandle.value = initialHandle;
  } else {
    goalModalHandleGroup.classList.add('hidden');
    goalModalHandle.required = false;
    goalModalHandle.value = '';
  }

  goalModal.classList.remove('hidden');
  requestAnimationFrame(() => {
    const target = requireHandle && !initialHandle ? goalModalHandle : goalModalInput;
    target.focus();
    if (target.value) target.select();
  });

  return new Promise((resolve) => {
    goalModalResolver = resolve;
  });
}

goalModalForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const value = goalModalInput.value.trim();
  const handle = goalModalHandle.value.trim();
  if (goalModalHandle.required && handle.length < 2) {
    goalModalError.textContent = 'Handle must be at least 2 characters.';
    goalModalError.classList.remove('hidden');
    return;
  }
  if (value.length < 2) {
    goalModalError.textContent = 'Please enter at least 2 characters.';
    goalModalError.classList.remove('hidden');
    return;
  }
  closeGoalModal({ value, handle });
});

document.getElementById('closeGoalModal').addEventListener('click', () => closeGoalModal(null));
document.getElementById('cancelGoalModal').addEventListener('click', () => closeGoalModal(null));
goalModal.addEventListener('click', (e) => {
  if (e.target === goalModal) closeGoalModal(null);
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !goalModal.classList.contains('hidden')) {
    closeGoalModal(null);
  }
});

// --- JOIN & COMMIT MODAL ---
async function openCommitModal(slug) {
  await ensureGuestSession();
  const res = await fetch(`/api/rooms/${encodeURIComponent(slug)}`);
  if (!res.ok) {
    showToast('Room not found or invite link expired.');
    return;
  }
  const data = await res.json();
  state.pendingJoinSlug = slug;

  const result = await openGoalModal({
    title: `Commit Goal — ${data.room.name}`,
    subtitle: `${data.room.focus_mins}m silent block followed by ${data.room.break_mins}m check-in.`,
    label: 'One Specific Goal for This Block',
    placeholder: 'e.g. Solve 2 graph problems',
    initialValue: '',
    submitText: 'Lock In & Enter Room',
    requireHandle: false,
  });
  if (!result) return;

  socket.emit('join_room', { slug: state.pendingJoinSlug, goalText: result.value }, (ack) => {
    if (!ack?.ok) {
      showToast(ack?.error || 'Could not join room.');
      return;
    }
    enterRoomView(ack);
  });
}

// --- ROOM VIEW ---
function enterRoomView(payload) {
  state.user = payload.user;
  state.room = payload.room;
  state.roomState = payload.state;
  state.members = payload.members || [];
  state.messages = payload.messages || [];
  updateClockOffset(payload.state?.serverNow);

  lobbyView.classList.add('hidden');
  journalView.classList.add('hidden');
  roomView.classList.remove('hidden');
  document.getElementById('openCreateRoomBtn')?.classList.add('hidden');
  leaveRoomBtn.classList.remove('hidden');
  renderTopUser();

  document.getElementById('roomTitle').textContent = state.room.name;
  document.getElementById('roomSubtitle').textContent =
    `${state.room.focus_mins}m Silent Focus • ${state.room.break_mins}m Structured Check-In`;

  renderPhaseUI();
  renderDeskGrid();
  renderMessages();
  startRoomLoops();
}

function exitRoomView() {
  stopRoomLoops();
  audio.setSound('off');
  document.querySelectorAll('#ambientPills [data-sound]').forEach((p) => {
    p.classList.toggle('active', p.dataset.sound === 'off');
  });
  ambientVolume.disabled = true;
  ambientVolume.classList.add('is-disabled');
  if (muteToggleBtn) muteToggleBtn.disabled = true;

  state.room = null;
  state.roomState = null;
  state.members = [];
  state.messages = [];

  roomView.classList.add('hidden');
  document.body.classList.remove('in-focus-room');
  document.body.classList.remove('in-break-room');
  updateFavicon('FOCUS');
  leaveRoomBtn.classList.add('hidden');
  document.getElementById('openCreateRoomBtn')?.classList.remove('hidden');
  lobbyView.classList.remove('hidden');
  loadLobby();
}

function renderPhaseUI() {
  if (!state.roomState) return;
  const isFocus = state.roomState.phase === 'FOCUS';

  roomView.classList.toggle('is-focus', isFocus);
  document.body.classList.toggle('in-focus-room', isFocus);
  document.body.classList.toggle('in-break-room', !isFocus);
  updateFavicon(state.roomState.phase);
  phaseBadge.textContent = isFocus ? 'Focus locked' : 'Check-in open';
  phaseBadge.className = `phase-tag ${isFocus ? 'phase-focus' : 'phase-break'}`;
  timerLabel.textContent = isFocus
    ? `Silent focus block · Cycle #${state.roomState.cycleNumber}`
    : `5-min check-in · Cycle #${state.roomState.cycleNumber}`;
  const isDark = getTheme() === 'dark';
  timerProgressBar.style.background = isFocus ? (isDark ? '#D27A50' : '#B84C2B') : (isDark ? '#D97706' : '#A16207');

  // Check-in banner
  if (isFocus) {
    checkinBanner.classList.add('hidden');
    document.querySelectorAll('[data-checkin]').forEach((b) => b.classList.remove('is-selected'));
  } else {
    const me = state.members.find((m) => m.userId === state.user?.id);
    checkinGoalPreview.textContent = me ? me.goalText : '';
    checkinBanner.classList.remove('hidden');
  }

  // Chat lock UI (mirrored by server-side 403 enforcement)
  chatLockIcon.textContent = isFocus ? 'LOCKED' : 'UNLOCKED';
  chatLockIcon.className = `lock-pill ${isFocus ? '' : 'unlocked'}`;
  chatStatusText.textContent = isFocus ? 'Locked during focus' : 'Open for 5-min check-in';
  chatInput.disabled = isFocus;
  chatSendBtn.disabled = isFocus;
  chatInput.placeholder = isFocus ? 'Chat is locked during focus...' : 'Share how your block went...';
}

function updateTimerDisplay() {
  if (!state.roomState) return;
  const serverNow = Date.now() + state.clockOffsetMs;
  const totalMs = Math.max(1, state.roomState.phaseEndsAt - state.roomState.phaseStartedAt);
  const remMs = Math.max(0, state.roomState.phaseEndsAt - serverNow);
  const remSec = Math.ceil(remMs / 1000);

  const formatted = formatMMSS(remSec);
  const phaseLabel = state.roomState.phase === 'BREAK' ? 'CHECK-IN' : 'FOCUS';
  timerDisplay.textContent = formatted;
  const pct = Math.max(0, Math.min(100, (remMs / totalMs) * 100));
  timerProgressBar.style.width = `${pct}%`;
  document.title = `${formatted} • ${phaseLabel} • ${state.room?.name || 'Silent Deep Work'}`;
}

function getInitials(name) {
  const parts = String(name || '?').trim().split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return String(name || '?').slice(0, 2).toUpperCase();
}

function renderDeskGrid() {
  memberCount.textContent = String(state.members.length);
  if (state.members.length === 0) {
    deskGrid.innerHTML = '<div class="empty-state">You are the only one here right now.</div>';
    return;
  }
  deskGrid.innerHTML = state.members
    .map((m) => {
      const isMe = m.userId === state.user?.id;
      const displayName = m.isGuest || String(m.username || '').startsWith('guest_') ? 'Guest' : m.username;
      let statusHtml = `<span class="desk-status-pill"><span class="pulse-dot"></span> Focusing</span>`;
      let cardStatusClass = '';
      if (state.roomState?.phase === 'BREAK') {
        if (m.status === 'done') {
          statusHtml = `<span class="desk-status-pill is-done">✓ Done</span>`;
          cardStatusClass = 'status-done';
        } else if (m.status === 'partial') {
          statusHtml = `<span class="desk-status-pill is-partial">◐ Partial</span>`;
          cardStatusClass = 'status-partial';
        } else if (m.status === 'missed') {
          statusHtml = `<span class="desk-status-pill is-blocked">✕ Blocked</span>`;
          cardStatusClass = 'status-missed';
        } else {
          statusHtml = `<span class="desk-status-pill">○ Awaiting check-in</span>`;
        }
      }
      return `
        <div class="desk-card ${isMe ? 'is-me' : ''} ${cardStatusClass}">
          <div class="desk-user">
            <div class="desk-avatar-pill">${escapeHtml(getInitials(displayName))}</div>
            <div>
              <div class="desk-name">${escapeHtml(displayName)} ${isMe ? '(You)' : ''}</div>
              <div class="desk-streak">${m.currentStreak || 0}d streak</div>
            </div>
          </div>
          <div class="desk-goal">
            <span class="desk-goal-prefix">Targeting</span>
            ${escapeHtml(m.goalText)}
          </div>
          ${statusHtml}
        </div>
      `;
    })
    .join('');
}

function renderMessages() {
  if (!state.messages || state.messages.length === 0) {
    chatMessages.innerHTML =
      state.roomState?.phase === 'FOCUS'
        ? '<div class="chat-empty">Chat unlocks automatically when the timer hits 00:00.</div>'
        : '<div class="chat-empty">Break started! Drop a quick check-in note.</div>';
    return;
  }
  chatMessages.innerHTML = state.messages
    .map((msg) => {
      if (msg.type === 'checkin_log') {
        const isDark = getTheme() === 'dark';
        const badgeColor =
          msg.status === 'done'
            ? (isDark ? '#4ADE80' : '#166534')
            : msg.status === 'partial'
              ? '#D97706'
              : (isDark ? '#D27A50' : '#B84C2B');
        const label = msg.status === 'done' ? 'Done' : msg.status === 'partial' ? 'Partial' : 'Blocked';
        const isMe = msg.userId === state.user?.id;
        const name = msg.isGuest || String(msg.username || '').startsWith('guest_') ? 'Guest' : msg.username;
        return `
          <div class="chat-msg-log">
            <strong>${escapeHtml(name)}${isMe ? ' (You)' : ''}</strong> marked their goal as <strong style="color:${badgeColor}">${label}</strong>
          </div>
        `;
      }
      const isMe = msg.userId === state.user?.id;
      const authorName = String(msg.username || '').startsWith('guest_') ? 'Guest' : msg.username;
      const timeStr = msg.createdAt
        ? new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : '';
      return `
        <div class="chat-msg">
          <div class="chat-msg-head">
            <span class="chat-msg-author">${escapeHtml(authorName)}${isMe ? ' (You)' : ''}</span>
            <span class="chat-msg-time">${timeStr}</span>
          </div>
          <div>${escapeHtml(msg.text)}</div>
        </div>
      `;
    })
    .join('');
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function startRoomLoops() {
  stopRoomLoops();
  updateTimerDisplay();
  state.timerInterval = setInterval(updateTimerDisplay, 250);
  state.heartbeatInterval = setInterval(() => {
    socket.emit('heartbeat', (ack) => {
      if (ack?.ok && ack.serverNow) {
        updateClockOffset(ack.serverNow);
      }
    });
  }, 10_000);
}

function stopRoomLoops() {
  if (state.timerInterval) clearInterval(state.timerInterval);
  if (state.heartbeatInterval) clearInterval(state.heartbeatInterval);
  state.timerInterval = null;
  state.heartbeatInterval = null;
  document.title = 'Silent Deep Work';
}

// --- SOCKET EVENTS ---
socket.on('phase_change', (payload) => {
  if (!state.room || payload.roomId !== state.room.id) return;
  state.roomState = payload;
  updateClockOffset(payload.serverNow);
  if (payload.phase === 'BREAK') {
    audio.playChime();
    showToast('Focus block complete! 5-minute check-in is open.');
  } else {
    state.messages = [];
    showToast('New silent focus block started.');
  }
  renderPhaseUI();
  renderDeskGrid();
  renderMessages();
  updateTimerDisplay();
});

socket.on('presence_update', (payload) => {
  if (!state.room || payload.roomId !== state.room.id) return;
  state.members = payload.members || [];
  updateClockOffset(payload.serverNow);
  renderDeskGrid();
});

socket.on('chat_message', (msg) => {
  if (!state.room || msg.roomId !== state.room.id) return;
  if (msg.type === 'checkin_log') {
    const existingIdx = state.messages.findIndex(
      (m) => m.type === 'checkin_log' && m.userId === msg.userId
    );
    if (existingIdx !== -1) {
      state.messages[existingIdx] = msg;
    } else {
      state.messages.push(msg);
    }
  } else {
    state.messages.push(msg);
  }
  renderMessages();
});

socket.on('chat_error', (err) => {
  showToast(err?.error || 'Message rejected by server.');
});

// --- INTERACTIONS ---
chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  socket.emit('send_message', { text }, (ack) => {
    if (!ack?.ok) {
      showToast(ack?.error || 'Chat is locked.');
      return;
    }
    chatInput.value = '';
  });
});

document.querySelectorAll('[data-checkin]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const status = btn.dataset.checkin;
    socket.emit('submit_checkin', { status }, (ack) => {
      if (!ack?.ok) {
        showToast(ack?.error || 'Check-in failed.');
        return;
      }
      document.querySelectorAll('[data-checkin]').forEach((b) => b.classList.remove('is-selected'));
      btn.classList.add('is-selected');
      if (ack.member) {
        const idx = state.members.findIndex((m) => m.userId === ack.member.userId);
        if (idx !== -1) state.members[idx] = ack.member;
        renderDeskGrid();
      }
      if (state.user) {
        state.user.current_streak = ack.currentStreak;
        renderTopUser();
      }
      showToast(`Logged as ${status.toUpperCase()} • Streak: ${ack.currentStreak}d`);
    });
  });
});

leaveRoomBtn.addEventListener('click', () => {
  socket.emit('leave_room', () => exitRoomView());
});

document.getElementById('brandBtn').addEventListener('click', () => {
  if (state.room) {
    socket.emit('leave_room', () => exitRoomView());
  } else if (!journalView.classList.contains('hidden')) {
    closeJournalView();
  }
});

const skipPhaseBtn = document.getElementById('skipPhaseBtn');
const isLocalDev = ['localhost', '127.0.0.1'].includes(window.location.hostname);
if (isLocalDev) {
  skipPhaseBtn.classList.remove('hidden');
}

skipPhaseBtn.addEventListener('click', () => {
  socket.emit('skip_phase', (ack) => {
    if (!ack?.ok) showToast(ack?.error || 'Could not skip phase.');
  });
});

document.getElementById('copyInviteBtn').addEventListener('click', async () => {
  if (!state.room) return;
  const url = `${window.location.origin}/?room=${encodeURIComponent(state.room.slug)}`;
  await navigator.clipboard.writeText(url);
  showToast('Invite link copied to clipboard.');
});

document.getElementById('editGoalBtn').addEventListener('click', async () => {
  const me = state.members.find((m) => m.userId === state.user?.id);
  const result = await openGoalModal({
    title: 'Update Block Goal',
    subtitle: 'One concrete target for this focus session.',
    label: 'Goal',
    placeholder: 'e.g. Solve 2 graph problems',
    initialValue: me?.goalText || '',
    submitText: 'Save Goal',
    requireHandle: false,
  });
  if (!result) return;
  socket.emit('update_goal', { goalText: result.value }, (ack) => {
    if (!ack?.ok) {
      showToast(ack?.error || 'Could not update goal.');
      return;
    }
    showToast('Block goal updated.');
  });
});

// Ambient audio controls
let lastNonZeroVol = 35;
document.querySelectorAll('#ambientPills [data-sound]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#ambientPills [data-sound]').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    const sound = btn.dataset.sound;
    const isOff = sound === 'off';
    ambientVolume.disabled = isOff;
    ambientVolume.classList.toggle('is-disabled', isOff);
    if (muteToggleBtn) muteToggleBtn.disabled = isOff;
    audio.setSound(sound);
  });
});

muteToggleBtn?.addEventListener('click', () => {
  const cur = Number(ambientVolume.value);
  if (cur > 0) {
    lastNonZeroVol = cur;
    ambientVolume.value = '0';
    if (volumeReadout) volumeReadout.textContent = '0%';
    audio.setVolume(0);
  } else {
    ambientVolume.value = String(lastNonZeroVol || 35);
    if (volumeReadout) volumeReadout.textContent = `${ambientVolume.value}%`;
    audio.setVolume(Number(ambientVolume.value) / 100);
  }
});

ambientVolume.addEventListener('input', (e) => {
  const val = Number(e.target.value);
  if (val > 0) lastNonZeroVol = val;
  if (volumeReadout) volumeReadout.textContent = `${val}%`;
  audio.setVolume(val / 100);
});

// Create room modal
document.getElementById('openCreateRoomBtn').addEventListener('click', async () => {
  await ensureGuestSession();
  createRoomModal.classList.remove('hidden');
  requestAnimationFrame(() => document.getElementById('newRoomName').focus());
});

document.getElementById('closeCreateRoomModal').addEventListener('click', () => {
  createRoomModal.classList.add('hidden');
});

document.getElementById('cancelCreateRoomModal')?.addEventListener('click', () => {
  createRoomModal.classList.add('hidden');
});

createRoomModal.addEventListener('click', (e) => {
  if (e.target === createRoomModal) createRoomModal.classList.add('hidden');
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!createRoomModal.classList.contains('hidden')) createRoomModal.classList.add('hidden');
  }
});

createRoomForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('createRoomError');
  errEl.classList.add('hidden');

  const payload = {
    name: document.getElementById('newRoomName').value.trim(),
    description: document.getElementById('newRoomDesc').value.trim(),
    focusMins: Number(document.getElementById('newRoomFocus').value),
    breakMins: Number(document.getElementById('newRoomBreak').value),
    isPrivate: document.getElementById('newRoomPrivate').checked,
  };

  const createBtn = document.getElementById('createRoomSubmitBtn');
  if (createBtn) {
    createBtn.disabled = true;
    createBtn.textContent = 'Creating...';
  }

  const res = await fetch('/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (createBtn) {
    createBtn.disabled = false;
    createBtn.textContent = 'Create room';
  }
  if (!res.ok) {
    errEl.textContent = data.error || 'Failed to create room.';
    errEl.classList.remove('hidden');
    return;
  }

  createRoomModal.classList.add('hidden');
  createRoomForm.reset();
  if (!payload.isPrivate) await loadLobby();
  openCommitModal(data.room.slug);
});

// Hero quick join & Auth Modal + User Dropdown
heroQuickJoinBtn.addEventListener('click', () => {
  const slug = heroQuickJoinBtn.dataset.slug || 'dsa-grind';
  openCommitModal(slug);
});

function setAuthMode(mode) {
  authMode = mode;
  const isReg = mode === 'register';
  authTabLogin.classList.toggle('active', !isReg);
  authTabRegister.classList.toggle('active', isReg);
  authTabLogin.setAttribute('aria-selected', String(!isReg));
  authTabRegister.setAttribute('aria-selected', String(isReg));
  authHandleGroup.classList.toggle('hidden', !isReg);
  authHandle.required = isReg;
  authPassword.autocomplete = isReg ? 'new-password' : 'current-password';
  submitAuthBtn.textContent = isReg ? 'Create Account' : 'Sign In';
  document.getElementById('authModalTitle').textContent = isReg
    ? 'Create your account'
    : 'Sign in to save your progress';
  authError.classList.add('hidden');
}

function openAuthModal(mode = 'login') {
  setAuthMode(mode);
  authForm.reset();
  authModal.classList.remove('hidden');
  requestAnimationFrame(() => {
    (mode === 'register' ? authHandle : authEmail).focus();
  });
}

function closeAuthModal() {
  authModal.classList.add('hidden');
  authError.classList.add('hidden');
  authPassword.type = 'password';
  const toggleBtn = document.getElementById('togglePasswordBtn');
  if (toggleBtn) {
    toggleBtn.textContent = 'Show';
    toggleBtn.setAttribute('aria-pressed', 'false');
  }
}

document.getElementById('togglePasswordBtn')?.addEventListener('click', (e) => {
  const btn = e.currentTarget;
  const isHidden = authPassword.type === 'password';
  authPassword.type = isHidden ? 'text' : 'password';
  btn.textContent = isHidden ? 'Hide' : 'Show';
  btn.setAttribute('aria-pressed', String(isHidden));
});

authTabLogin.addEventListener('click', () => setAuthMode('login'));
authTabRegister.addEventListener('click', () => setAuthMode('register'));
signInBtn.addEventListener('click', () => openAuthModal('login'));
document.getElementById('closeAuthModal').addEventListener('click', closeAuthModal);
document.getElementById('cancelAuthModal').addEventListener('click', closeAuthModal);
authModal.addEventListener('click', (e) => {
  if (e.target === authModal) closeAuthModal();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !authModal.classList.contains('hidden')) {
    closeAuthModal();
  }
});

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  authError.classList.add('hidden');

  const emailVal = authEmail.value.trim();
  const passwordVal = authPassword.value;
  const handleVal = authHandle.value.trim();

  if (authMode === 'register' && handleVal.length < 2) {
    authError.textContent = 'Handle must be at least 2 characters.';
    authError.classList.remove('hidden');
    authHandle.focus();
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
    authError.textContent = 'Please enter a valid email address.';
    authError.classList.remove('hidden');
    authEmail.focus();
    return;
  }
  if (passwordVal.length < 6) {
    authError.textContent = 'Password must be at least 6 characters.';
    authError.classList.remove('hidden');
    authPassword.focus();
    return;
  }

  const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
  const payload =
    authMode === 'register'
      ? { username: handleVal, email: emailVal, password: passwordVal }
      : { email: emailVal, password: passwordVal };

  submitAuthBtn.disabled = true;
  submitAuthBtn.textContent = authMode === 'register' ? 'Creating account...' : 'Signing in...';

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  submitAuthBtn.disabled = false;
  submitAuthBtn.textContent = authMode === 'register' ? 'Create account' : 'Sign in';
  if (!res.ok) {
    authError.textContent = data.error || 'Authentication failed.';
    authError.classList.remove('hidden');
    return;
  }

  state.user = data.user;
  renderTopUser();
  reconnectSocketWithSession();
  closeAuthModal();
  showToast(authMode === 'register' ? `Welcome, ${data.user.username}!` : `Signed in as ${data.user.username}`);
});

// Navbar dropdown & Proof of Work modal
userMenuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = !userDropdownMenu.classList.contains('hidden');
  userDropdownMenu.classList.toggle('hidden', isOpen);
  userMenuBtn.setAttribute('aria-expanded', String(!isOpen));
});

document.addEventListener('click', () => {
  userDropdownMenu.classList.add('hidden');
  userMenuBtn.setAttribute('aria-expanded', 'false');
});

function closeJournalView() {
  journalView.classList.add('hidden');
  if (state.room) {
    roomView.classList.remove('hidden');
  } else {
    lobbyView.classList.remove('hidden');
  }
}

async function openProfileModal() {
  await ensureGuestSession();
  const res = await fetch('/api/profile');
  if (!res.ok) return;
  const profile = await res.json();
  state.user.current_streak = profile.stats.currentStreak;
  renderTopUser();
  renderProfileModal(profile);
  lobbyView.classList.add('hidden');
  roomView.classList.add('hidden');
  journalView.classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

guestStatsBtn.addEventListener('click', openProfileModal);
menuProofBtn.addEventListener('click', () => {
  userDropdownMenu.classList.add('hidden');
  openProfileModal();
});

menuSignOutBtn.addEventListener('click', async () => {
  userDropdownMenu.classList.add('hidden');
  await fetch('/api/auth/logout', { method: 'POST' });
  state.user = null;
  await ensureGuestSession();
  if (!journalView.classList.contains('hidden')) {
    await openProfileModal();
  }
  showToast('Signed out. Switched to Guest mode.');
});

document.getElementById('backToLibraryBtn')?.addEventListener('click', closeJournalView);

document.getElementById('nudgeSignInBtn').addEventListener('click', () => {
  openAuthModal('register');
});

async function loadOAuthProviders() {
  try {
    const res = await fetch('/api/auth/providers');
    if (!res.ok) return;
    const providers = await res.json();
    const oauthSection = document.getElementById('oauthSection');
    const oauthButtons = document.getElementById('oauthButtons');
    const googleBtn = document.getElementById('googleOAuthBtn');
    const githubBtn = document.getElementById('githubOAuthBtn');

    googleBtn.classList.toggle('hidden', !providers.google);
    githubBtn.classList.toggle('hidden', !providers.github);

    const enabledCount = Number(Boolean(providers.google)) + Number(Boolean(providers.github));
    oauthSection.classList.toggle('hidden', enabledCount === 0);
    oauthButtons.classList.toggle('single-provider', enabledCount === 1);
  } catch {
    // Keep OAuth hidden if unavailable
  }
}

// Boot
async function init() {
  await loadOAuthProviders();
  const res = await fetch('/api/auth/me');
  if (res.ok) {
    const data = await res.json();
    state.user = data.user;
  }
  if (!state.user) {
    await ensureGuestSession();
  } else {
    renderTopUser();
  }

  await loadLobby();
  state.lobbyPollInterval = setInterval(() => {
    if (!state.room) loadLobby().catch(() => {});
  }, 5000);

  const params = new URLSearchParams(window.location.search);
  const authErr = params.get('auth_error');
  if (authErr) {
    openAuthModal('login');
    authError.textContent =
      authErr === 'oauth_unconfigured'
        ? 'OAuth provider is not configured on this server.'
        : 'OAuth sign-in was cancelled or failed. Please try again.';
    authError.classList.remove('hidden');
    params.delete('auth_error');
    const cleanQuery = params.toString();
    window.history.replaceState({}, '', cleanQuery ? `/?${cleanQuery}` : '/');
  }

  const inviteSlug = params.get('room');
  if (inviteSlug) {
    openCommitModal(inviteSlug);
  }
}

init();
