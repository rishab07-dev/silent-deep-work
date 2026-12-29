const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function renderProfileModal(profile) {
  const { user, stats, heatmap, recentLogs } = profile;

  const displayName = user.is_guest ? 'Guest' : user.username;
  document.getElementById('profileTitle').textContent = `${displayName} — Proof of Work`;
  document.getElementById('profileSubtitle').textContent = 'Personal focus log & consistency';

  const nudgeEl = document.getElementById('guestSaveNudge');
  if (nudgeEl) {
    nudgeEl.classList.toggle('hidden', !user.is_guest);
  }

  const completionRate =
    stats.totalSessions > 0
      ? Math.round(((stats.doneCount + stats.partialCount * 0.5) / stats.totalSessions) * 100)
      : 0;

  document.getElementById('profileStats').innerHTML = `
    <div class="stat-box">
      <div class="stat-val">${stats.currentStreak}d</div>
      <div class="stat-lbl">Current streak</div>
      <div class="stat-sub">Consecutive active days</div>
    </div>
    <div class="stat-box">
      <div class="stat-val">${stats.totalSessions}</div>
      <div class="stat-lbl">Logged blocks</div>
      <div class="stat-sub">${stats.doneCount} done &middot; ${stats.partialCount} partial</div>
    </div>
    <div class="stat-box">
      <div class="stat-val">${stats.totalFocusMinutes}m</div>
      <div class="stat-lbl">Focus minutes</div>
      <div class="stat-sub">${(stats.totalFocusMinutes / 60).toFixed(1)}h deep work</div>
    </div>
    <div class="stat-box">
      <div class="stat-val">${completionRate}%</div>
      <div class="stat-lbl">Goal completion</div>
      <div class="stat-sub">Target hit rate</div>
    </div>
  `;

  // Ensure 52 full week columns (364 days aligned to Sunday) using genuine data only
  let fullHeatmap = Array.isArray(heatmap) ? [...heatmap] : [];
  if (fullHeatmap.length > 0 && fullHeatmap.length < 358) {
    const firstDate = new Date(`${fullHeatmap[0].date}T00:00:00Z`);
    const needed = 364 - fullHeatmap.length;
    const prefix = [];
    for (let i = needed; i >= 1; i -= 1) {
      const d = new Date(firstDate);
      d.setUTCDate(d.getUTCDate() - i);
      prefix.push({ date: d.toISOString().slice(0, 10), count: 0, doneCount: 0 });
    }
    fullHeatmap = [...prefix, ...fullHeatmap];
  }

  // Group into 7-day week columns and render month labels
  const weeks = [];
  for (let i = 0; i < fullHeatmap.length; i += 7) {
    weeks.push(fullHeatmap.slice(i, i + 7));
  }

  let lastMonth = -1;
  let lastLabeledCol = -99;
  const monthLabelsHtml = weeks
    .map((week, colIdx) => {
      const firstDay = week[0];
      if (!firstDay) return '<span class="hm-month-label"></span>';
      const monthIdx = new Date(`${firstDay.date}T00:00:00Z`).getUTCMonth();
      if (colIdx === 0) {
        const next1 = weeks[1]?.[0] ? new Date(`${weeks[1][0].date}T00:00:00Z`).getUTCMonth() : monthIdx;
        const next2 = weeks[2]?.[0] ? new Date(`${weeks[2][0].date}T00:00:00Z`).getUTCMonth() : monthIdx;
        if (next1 !== monthIdx || next2 !== monthIdx) {
          lastMonth = monthIdx;
          return '<span class="hm-month-label"></span>';
        }
      }
      if (monthIdx !== lastMonth && colIdx - lastLabeledCol >= 3) {
        lastMonth = monthIdx;
        lastLabeledCol = colIdx;
        return `<span class="hm-month-label">${MONTHS[monthIdx]}</span>`;
      }
      return '<span class="hm-month-label"></span>';
    })
    .join('');

  const cellsHtml = fullHeatmap
    .map((day) => {
      let level = 0;
      if (day.count >= 5) level = 4;
      else if (day.count >= 3) level = 3;
      else if (day.count === 2) level = 2;
      else if (day.count === 1) level = 1;
      const mins = day.count * 25;
      const tip = `${day.date} · ${day.count} block${day.count === 1 ? '' : 's'} (${day.doneCount} done · ~${mins}m)`;
      return `<div class="hm-cell hm-${level}" tabindex="0" data-tip="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"></div>`;
    })
    .join('');

  const grid = document.getElementById('heatmapGrid');
  grid.innerHTML = `
    <div class="hm-months-row" style="grid-template-columns: repeat(${weeks.length}, minmax(12px, 1fr));">${monthLabelsHtml}</div>
    <div class="hm-cells-grid" style="grid-template-columns: repeat(${weeks.length}, minmax(12px, 1fr));">${cellsHtml}</div>
  `;

  attachHeatmapTooltips(grid);
  renderWeeklyAndMonthlyCharts(weeks, heatmap);

  const logsEl = document.getElementById('recentLogsList');
  if (recentLogs.length === 0) {
    logsEl.innerHTML = '<div class="empty-state">No completed focus blocks logged yet. Complete a focus session to start your log.</div>';
    return;
  }

  logsEl.innerHTML = recentLogs
    .map((log) => {
      const badgeClass =
        log.status === 'done'
          ? ''
          : log.status === 'partial'
            ? 'phase-break'
            : '';
      const dateStr = new Date(log.ended_at).toLocaleDateString();
      return `
        <div class="log-item">
          <div>
            <div><strong>${escapeHtml(log.goal_text)}</strong></div>
            <div class="muted-text">${escapeHtml(log.room_name)} &middot; ${dateStr}</div>
          </div>
          <span class="phase-tag ${badgeClass}">${escapeHtml(log.status)}</span>
        </div>
      `;
    })
    .join('');
}

function renderWeeklyAndMonthlyCharts(weeks, heatmap) {
  const weeklyEl = document.getElementById('weeklyChart');
  const monthlyEl = document.getElementById('monthlyChart');
  if (!weeklyEl || !monthlyEl) return;

  // Last 8 weeks (genuine data only — no mock padding)
  const last8 = weeks.slice(-8);
  const weekTotals = last8.map((w, idx) => {
    const blocks = w.reduce((sum, d) => sum + (d.count || 0), 0);
    const done = w.reduce((sum, d) => sum + (d.doneCount || 0), 0);
    const firstDate = w[0]?.date || '';
    return {
      label: `W${idx + 1}`,
      total: blocks,
      done,
      mins: blocks * 25,
      range: firstDate ? `Week of ${firstDate}` : `Week ${idx + 1}`,
    };
  });
  const maxWeek = Math.max(1, ...weekTotals.map((w) => w.total));

  weeklyEl.innerHTML = weekTotals
    .map((w) => {
      const pct = Math.max(4, Math.round((w.total / maxWeek) * 76));
      const tip = `${w.range} · ${w.total} block${w.total === 1 ? '' : 's'} (${w.done} done · ~${w.mins}m)`;
      return `
        <div class="bar-col" tabindex="0" data-tip="${escapeHtml(tip)}">
          <span class="bar-count">${w.total > 0 ? w.total : ''}</span>
          <div class="bar-fill ${w.total > 0 ? 'has-data' : ''}" style="height:${w.total > 0 ? pct : 3}%"></div>
          <span class="bar-lbl">${w.label}</span>
        </div>
      `;
    })
    .join('');

  // Monthly totals across available heatmap range
  const monthMap = new Map();
  for (const day of heatmap) {
    const ym = day.date.slice(0, 7);
    const prev = monthMap.get(ym) || { total: 0, done: 0 };
    prev.total += day.count || 0;
    prev.done += day.doneCount || 0;
    monthMap.set(ym, prev);
  }
  const months = Array.from(monthMap.entries()).slice(-6);
  const maxMonth = Math.max(1, ...months.map(([, v]) => v.total));

  monthlyEl.innerHTML = months
    .map(([ym, v]) => {
      const mIdx = Number(ym.slice(5, 7)) - 1;
      const lbl = MONTHS[mIdx] || ym;
      const pct = Math.max(4, Math.round((v.total / maxMonth) * 76));
      const tip = `${lbl} ${ym.slice(0, 4)} · ${v.total} block${v.total === 1 ? '' : 's'} (${v.done} done · ~${v.total * 25}m)`;
      return `
        <div class="bar-col" tabindex="0" data-tip="${escapeHtml(tip)}">
          <span class="bar-count">${v.total > 0 ? v.total : ''}</span>
          <div class="bar-fill ${v.total > 0 ? 'has-data' : ''}" style="height:${v.total > 0 ? pct : 3}%"></div>
          <span class="bar-lbl">${lbl}</span>
        </div>
      `;
    })
    .join('');

  attachHeatmapTooltips(weeklyEl);
  attachHeatmapTooltips(monthlyEl);
}

function attachHeatmapTooltips(grid) {
  const tooltip = document.getElementById('heatmapTooltip');
  if (!tooltip) return;

  const show = (cell) => {
    const text = cell.dataset.tip;
    if (!text) return;
    const rect = cell.getBoundingClientRect();
    tooltip.textContent = text;
    tooltip.style.left = `${rect.left + rect.width / 2}px`;
    tooltip.style.top = `${rect.top - 8}px`;
    tooltip.classList.remove('hidden');
  };

  const hide = () => tooltip.classList.add('hidden');

  grid.querySelectorAll('[data-tip]').forEach((cell) => {
    cell.addEventListener('mouseenter', () => show(cell));
    cell.addEventListener('focus', () => show(cell));
    cell.addEventListener('mouseleave', hide);
    cell.addEventListener('blur', hide);
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
