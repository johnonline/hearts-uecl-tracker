'use strict';

/* ============================================================
   Hearts — UEFA Conference League permutations tracker
   Data: ESPN unofficial API (no key, CORS-enabled)
   ============================================================ */

const LEAGUE = 'uefa.europa.conf';
const HOSTS = [
  'https://site.web.api.espn.com',
  'https://site.api.espn.com',
];
const SCOREBOARD = h =>
  `${h}/apis/site/v2/sports/soccer/${LEAGUE}/scoreboard?dates=2026&limit=500`;
const HEARTS_ID = '262';
const POLL_MS = 60_000;
const CACHE_KEY = 'hearts-uecl-cache-v1';
const R16_CUTOFF = 8;    // ranks 1-8  -> round of 16
const PO_CUTOFF = 24;    // ranks 9-24 -> knockout playoff

const state = {
  matches: [],          // normalized league-phase matches
  teams: new Map(),     // id -> {id,name,short,abbr,logo}
  md6Ids: [],           // event ids on the final matchday
  sims: new Map(),      // eventId -> {h,a} user-entered scoreline
  dirty: new Set(),     // eventIds the user has edited (never auto-overwrite)
  usingCache: false,
  lastFetch: null,
  permOutcome: 'W',
  baselineRank: new Map(), // teamId -> rank from real results only
};

/* ---------------- data ---------------- */

async function fetchScoreboard() {
  let lastErr;
  for (const host of HOSTS) {
    try {
      const res = await fetch(SCOREBOARD(host), { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) { lastErr = err; }
  }
  throw lastErr;
}

function normalizeEvent(e) {
  const comp = e.competitions && e.competitions[0];
  if (!comp) return null;
  const home = comp.competitors.find(c => c.homeAway === 'home');
  const away = comp.competitors.find(c => c.homeAway === 'away');
  if (!home || !away) return null;
  const st = (comp.status && comp.status.type) || e.status.type;
  const pre = st.state === 'pre';
  const num = v => (v === undefined || v === null || v === '' ? null : parseInt(v, 10));
  return {
    id: e.id,
    date: e.date,
    homeId: String(home.team.id),
    awayId: String(away.team.id),
    homeScore: pre ? null : num(home.score),
    awayScore: pre ? null : num(away.score),
    state: st.state,                       // 'pre' | 'in' | 'post'
    detail: st.shortDetail || st.detail || st.description || '',
    clock: (e.status && e.status.displayClock) || '',
    venue: (comp.venue && comp.venue.fullName) || '',
  };
}

function registerTeam(t) {
  const id = String(t.id);
  if (!state.teams.has(id)) {
    state.teams.set(id, {
      id,
      name: t.displayName || t.name || id,
      short: t.shortDisplayName || t.abbreviation || t.displayName || id,
      abbr: t.abbreviation || '',
      logo: t.logo || `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png`,
    });
  }
}

function ingest(json) {
  const events = (json.events || []).filter(e => e.season && e.season.slug === 'league-phase');
  const matches = [];
  for (const e of events) {
    const comp = e.competitions[0];
    for (const c of comp.competitors) registerTeam(c.team);
    const m = normalizeEvent(e);
    if (m) matches.push(m);
  }
  matches.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  state.matches = matches;

  // Final matchday = latest calendar date among league-phase matches
  const lastDay = matches.reduce((d, m) => (m.date.slice(0, 10) > d ? m.date.slice(0, 10) : d), '');
  state.md6Ids = matches.filter(m => m.date.slice(0, 10) === lastDay).map(m => m.id);
}

/* ---------------- table computation ---------------- */

function blankRow(team) {
  return { id: team.id, name: team.name, short: team.short, logo: team.logo,
           p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, agf: 0, aw: 0, pts: 0, oppIds: [] };
}

// Apply one result to a stat row. `isHome` tells us which side the team played.
function applyResult(row, gf, ga, isHome) {
  row.p += 1; row.gf += gf; row.ga += ga;
  if (!isHome) row.agf += gf;
  if (gf > ga) { row.w += 1; row.pts += 3; if (!isHome) row.aw += 1; }
  else if (gf === ga) { row.d += 1; row.pts += 1; }
  else row.l += 1;
}

// scoreFor(match) -> {h,a} | null
function buildRows(scoreFor) {
  const rows = new Map();
  for (const t of state.teams.values()) rows.set(t.id, blankRow(t));
  for (const m of state.matches) {
    rows.get(m.homeId).oppIds.push(m.awayId);
    rows.get(m.awayId).oppIds.push(m.homeId);
    const s = scoreFor(m);
    if (!s) continue;
    applyResult(rows.get(m.homeId), s.h, s.a, true);
    applyResult(rows.get(m.awayId), s.a, s.h, false);
  }
  for (const r of rows.values()) {
    r.oppPts = r.oppIds.reduce((sum, id) => sum + (rows.get(id) ? rows.get(id).pts : 0), 0);
  }
  return rows;
}

// UEFA league-phase tiebreakers. Returns <0 if a ranks above b, 0 if dead level.
function cmpLevel(a, b) {
  return b.pts - a.pts
    || (b.gf - b.ga) - (a.gf - a.ga)
    || b.gf - a.gf
    || b.agf - a.agf
    || b.w - a.w
    || b.aw - a.aw
    || b.oppPts - a.oppPts;
}

function sortTable(rows) {
  const arr = [...rows.values()];
  arr.sort((a, b) => cmpLevel(a, b) || a.name.localeCompare(b.name));
  arr.forEach((r, i) => { r.rank = i + 1; });
  return arr;
}

// Effective score for a match: user simulation wins, else real score if played/live.
function effectiveScore(m) {
  if (state.sims.has(m.id)) {
    const s = state.sims.get(m.id);
    if (s.h !== null && s.a !== null) return s;
  }
  if (m.state !== 'pre' && m.homeScore !== null && m.awayScore !== null) {
    return { h: m.homeScore, a: m.awayScore };
  }
  return null;
}

function currentTable() {
  return sortTable(buildRows(m => effectiveScore(m)));
}

function realTable() {
  return sortTable(buildRows(m =>
    (m.state !== 'pre' && m.homeScore !== null) ? { h: m.homeScore, a: m.awayScore } : null));
}

/* ---------------- rendering ---------------- */

const $ = sel => document.querySelector(sel);

// Escape untrusted (API-sourced) strings before injecting into innerHTML.
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Replace broken team-logo images (avoids inline onerror handlers for CSP).
document.addEventListener('error', e => {
  if (e.target && e.target.tagName === 'IMG') e.target.style.display = 'none';
}, true);

function fmtKickoff(iso) {
  const d = new Date(iso);
  return d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function renderStatus(table) {
  const card = $('#status-card');
  const h = table.find(r => r.id === HEARTS_ID);
  if (!h) { card.innerHTML = '<div class="status-loading">Hearts not found in league-phase data.</div>'; return; }

  const heartsMatch = state.matches.find(m => state.md6Ids.includes(m.id) && (m.homeId === HEARTS_ID || m.awayId === HEARTS_ID));
  const anyLive = state.matches.some(m => m.state === 'in');
  const md6Done = state.matches.filter(m => state.md6Ids.includes(m.id)).every(m => m.state === 'post');
  const simulated = state.dirty.size > 0;

  const gd = h.gf - h.ga;
  const gdTxt = (gd > 0 ? '+' : '') + gd;

  let verdict, cls;
  if (h.rank <= R16_CUTOFF) { verdict = 'TOP 8'; cls = 'in'; }
  else if (h.rank <= PO_CUTOFF) { verdict = 'IN — PLAYOFF'; cls = 'playoff'; }
  else { verdict = 'OUT'; cls = 'out'; }
  const sub = md6Done && !simulated
    ? 'final league-phase position'
    : simulated ? 'with your what-if scores'
    : anyLive ? 'as it stands — live' : 'current position';

  let fixtureTxt = '';
  if (heartsMatch) {
    const home = state.teams.get(heartsMatch.homeId).name;
    const away = state.teams.get(heartsMatch.awayId).name;
    const sc = heartsMatch.state === 'pre'
      ? fmtKickoff(heartsMatch.date)
      : `${heartsMatch.homeScore}–${heartsMatch.awayScore} · ${heartsMatch.detail}`;
    fixtureTxt = `${home} v ${away} — ${sc}` + (heartsMatch.venue ? ` · ${heartsMatch.venue}` : '');
  }

  card.innerHTML = `
    <div class="status-rank">
      <span class="rank-num">${h.rank}<small style="font-size:1.1rem">/${table.length}</small></span>
      <span class="rank-sub">${sub}</span>
    </div>
    <div class="status-mid">
      <div class="record">${esc(h.name)}: ${h.pts} pts &middot; ${h.w}W ${h.d}D ${h.l}L &middot; GD ${gdTxt} (${h.gf}&ndash;${h.ga})</div>
      <div class="next-fixture">${esc(fixtureTxt)}</div>
      <div class="note">Top 8 reach the round of 16 &middot; 9th&ndash;24th reach the knockout playoff &middot; below 24th &mdash; out</div>
    </div>
    <div class="verdict ${cls}">${verdict}<small>${h.rank <= R16_CUTOFF ? 'straight to round of 16' : h.rank <= PO_CUTOFF ? 'knockout playoff place' : 'eliminated below the playoff line'}</small></div>`;
}

function renderTable(table) {
  const body = $('#standings-body');
  body.innerHTML = table.map(r => {
    const zone = r.rank <= R16_CUTOFF ? 'zone-r16' : r.rank <= PO_CUTOFF ? 'zone-po' : 'zone-out';
    const cut = (r.rank === R16_CUTOFF || r.rank === PO_CUTOFF) ? ' cut-line' : '';
    const hearts = r.id === HEARTS_ID ? ' hearts-row' : '';
    const delta = state.baselineRank.get(r.id);
    const drift = delta && delta !== r.rank
      ? `<span style="font-size:.68rem;color:${r.rank < delta ? '#7fd6a8' : '#e88a93'}"> ${r.rank < delta ? '▲' : '▼'}${Math.abs(r.rank - delta)}</span>`
      : '';
    const gd = r.gf - r.ga;
    return `<tr class="${zone}${cut}${hearts}">
      <td class="num rank-cell">${r.rank}${drift}</td>
      <td class="team-col"><span class="row-team"><img src="${esc(r.logo)}" alt="" loading="lazy"><span>${esc(r.name)}</span></span></td>
      <td class="num">${r.p}</td><td class="num">${r.w}</td><td class="num">${r.d}</td><td class="num">${r.l}</td>
      <td class="num">${r.gf}</td><td class="num">${r.ga}</td><td class="num">${gd > 0 ? '+' + gd : gd}</td>
      <td class="num pts-cell">${r.pts}</td></tr>`;
  }).join('');

  const anyLive = state.matches.some(m => m.state === 'in');
  const tag = $('#table-mode');
  if (state.dirty.size > 0) { tag.textContent = 'simulated'; tag.className = 'tag'; }
  else if (anyLive) { tag.textContent = 'live'; tag.className = 'tag live'; }
  else { tag.textContent = 'as it stands'; tag.className = 'tag'; }
}

/* ---------------- fixtures / simulator ---------------- */

function scoreState(m) {
  const edited = state.dirty.has(m.id);
  if (edited) return { cls: 'sim', label: 'what-if' };
  if (m.state === 'in') return { cls: 'live', label: `live ${m.clock}`.trim() };
  if (m.state === 'post') return { cls: 'ft', label: m.detail || 'FT' };
  return { cls: 'scheduled', label: 'scheduled' };
}

function renderFixtures(analysis) {
  const wrap = $('#fixtures');
  const relevant = analysis ? analysis.relevantIds : new Set();
  const itemById = analysis ? new Map(analysis.items.map(i => [i.match.id, i])) : new Map();
  const dangerFor = m => {
    const it = itemById.get(m.id);
    if (!it || it.min === it.max) return null;
    return { bad: labelList(m, it.variants.filter(v => v.above === it.max)),
             good: labelList(m, it.variants.filter(v => v.above === it.min)) };
  };
  const md6 = state.matches.filter(m => state.md6Ids.includes(m.id));
  const rank = m =>
    (m.homeId === HEARTS_ID || m.awayId === HEARTS_ID) ? 0
    : relevant.has(m.id) ? 1 : 2;
  md6.sort((a, b) => rank(a) - rank(b) || state.teams.get(a.homeId).name.localeCompare(state.teams.get(b.homeId).name));

  const fixtureCard = m => {
      const home = state.teams.get(m.homeId), away = state.teams.get(m.awayId);
      const sim = state.sims.get(m.id) || { h: null, a: null };
      const hv = sim.h !== null ? sim.h : (m.homeScore ?? '');
      const av = sim.a !== null ? sim.a : (m.awayScore ?? '');
      const st = scoreState(m);
      const isHearts = m.homeId === HEARTS_ID || m.awayId === HEARTS_ID;
      const danger = dangerFor(m);
      const cls = ['fixture'];
      if (isHearts) cls.push('hearts-fixture');
      if (relevant.has(m.id)) cls.push('relevant');
      if (state.dirty.has(m.id)) cls.push('edited');
      return `<div class="${cls.join(' ')}" data-id="${esc(m.id)}">
        <div class="f-home f-name"><span>${esc(home.short)}</span><img src="${esc(home.logo)}" alt=""></div>
        <div class="score-box">
          <input type="number" min="0" max="20" inputmode="numeric" value="${hv}" data-side="h" aria-label="${esc(home.name)} score">
          <span class="dash">&ndash;</span>
          <input type="number" min="0" max="20" inputmode="numeric" value="${av}" data-side="a" aria-label="${esc(away.name)} score">
        </div>
        <div class="f-away f-name"><img src="${esc(away.logo)}" alt=""><span>${esc(away.short)}</span></div>
        <div class="f-meta">
          <span class="st ${st.cls}">${esc(st.label)}</span>
          <span>${fmtKickoff(m.date)}${m.venue ? ' · ' + esc(m.venue) : ''}</span>
          ${danger ? `<span class="f-danger" title="Danger for Hearts: ${esc(danger.bad)}"><svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-6h-2v-4h2v4z"/></svg>${esc(danger.bad)}</span>` : ''}
        </div>
      </div>`;
    };

  const priority = md6.filter(m => rank(m) < 2);
  const rest = md6.filter(m => rank(m) === 2);
  wrap.innerHTML = priority.map(fixtureCard).join('')
    + (rest.length
       ? `<details class="other-fixtures"><summary>${rest.length} other match${rest.length === 1 ? '' : 'es'} — can't affect Hearts</summary><div class="fix-list">${rest.map(fixtureCard).join('')}</div></details>`
       : '');

  wrap.querySelectorAll('input').forEach(inp => {
    inp.addEventListener('input', onScoreInput);
  });
}

function onScoreInput(e) {
  const card = e.target.closest('.fixture');
  const id = card.dataset.id;
  const h = card.querySelector('input[data-side="h"]').value;
  const a = card.querySelector('input[data-side="a"]').value;
  const parse = v => (v === '' ? null : Math.max(0, Math.min(20, parseInt(v, 10) || 0)));
  const hv = parse(h), av = parse(a);
  if (hv === null && av === null) { state.sims.delete(id); state.dirty.delete(id); }
  else { state.sims.set(id, { h: hv === null ? 0 : hv, a: av === null ? 0 : av }); state.dirty.add(id); }
  render();
}

/* ---------------- permutation analysis ---------------- */

const CANON = [
  { h: 1, a: 0, label: 'home win' },
  { h: 0, a: 0, label: 'draw' },
  { h: 0, a: 1, label: 'away win' },
];

function heartsDefaultScore(kind, heartsHome) {
  if (kind === 'W') return heartsHome ? { h: 1, a: 0 } : { h: 0, a: 1 };
  if (kind === 'D') return { h: 0, a: 0 };
  return heartsHome ? { h: 0, a: 1 } : { h: 1, a: 0 };
}

// Build stat rows for a scenario: real results + overrides Map(matchId->{h,a}).
function scenarioRows(overrides) {
  return buildRows(m => (overrides && overrides.has(m.id)) ? overrides.get(m.id) : effectiveScoreForAnalysis(m));
}

// For analysis, use real scores where they exist, baseline draw for unplayed non-overridden matches.
function effectiveScoreForAnalysis(m) {
  if (m.state !== 'pre' && m.homeScore !== null) return { h: m.homeScore, a: m.awayScore };
  return { h: 0, a: 0 }; // baseline: not-yet-played matches count as 0-0
}

function analyze(kind) {
  const heartsMatch = state.matches.find(m => state.md6Ids.includes(m.id) && (m.homeId === HEARTS_ID || m.awayId === HEARTS_ID));
  if (!heartsMatch) return null;

  // Hearts' scoreline: user's entry if it matches the outcome kind, else canonical margin.
  const heartsHome = heartsMatch.homeId === HEARTS_ID;
  let hScore = heartsDefaultScore(kind, heartsHome);
  const sim = state.sims.get(heartsMatch.id);
  if (sim && sim.h !== null && sim.a !== null) {
    const hWon = heartsHome ? sim.h > sim.a : sim.a > sim.h;
    const drawn = sim.h === sim.a;
    const s = drawn ? 'D' : hWon ? 'W' : 'L';
    if (s === kind) hScore = sim;
  }

  const overrides = new Map([[heartsMatch.id, hScore]]);
  const rows = scenarioRows(overrides);
  const hearts = rows.get(HEARTS_ID);
  const others = state.matches.filter(m => state.md6Ids.includes(m.id) && m.id !== heartsMatch.id);

  let minAbove = 0, maxAbove = 0, deadLevel = false;
  const items = [];

  for (const m of others) {
    const variants = [];
    for (const o of CANON) {
      const test = new Map(overrides);
      test.set(m.id, o);
      const r = scenarioRows(test);
      const home = r.get(m.homeId), away = r.get(m.awayId);
      const cH = cmpLevel(home, hearts), cA = cmpLevel(away, hearts);
      if (cH === 0 || cA === 0) deadLevel = true;
      // dead-level counts as above (conservative)
      const above = (cH <= 0 ? 1 : 0) + (cA <= 0 ? 1 : 0);
      variants.push({ o, above });
    }
    const min = Math.min(...variants.map(v => v.above));
    const max = Math.max(...variants.map(v => v.above));
    minAbove += min; maxAbove += max;
    items.push({ match: m, variants, min, max });
  }

  const relevantIds = new Set(items.filter(i => i.min !== i.max).map(i => i.match.id));
  const slack = (PO_CUTOFF - 1) - minAbove; // extra teams above Hearts still survivable
  const r16slack = (R16_CUTOFF - 1) - minAbove;

  let status;
  if (minAbove > PO_CUTOFF - 1) status = 'out';
  else if (maxAbove <= PO_CUTOFF - 1) status = 'safe';
  else status = 'depends';

  return { kind, hScore, heartsMatch, items, relevantIds, minAbove, maxAbove, slack, r16slack, status, deadLevel, heartsStats: hearts };
}

function outcomeLabel(m, o) {
  const home = state.teams.get(m.homeId).short, away = state.teams.get(m.awayId).short;
  if (o.h > o.a) return `${home} win`;
  if (o.h < o.a) return `${away} win`;
  return 'draw';
}

// Compress a list of outcome variants into the shortest readable label.
function labelList(m, variants) {
  const hasHome = variants.some(v => v.o.h > v.o.a);
  const hasAway = variants.some(v => v.o.h < v.o.a);
  const hasDraw = variants.some(v => v.o.h === v.o.a);
  if (hasHome && hasAway && hasDraw) return 'any result';
  if (hasHome && hasAway) return 'either team wins';
  return variants.map(v => outcomeLabel(m, v.o)).join(' or ');
}

function renderPerms(analysis) {
  const body = $('#perm-body');
  const md6 = state.matches.filter(m => state.md6Ids.includes(m.id));
  if (md6.length && md6.every(m => m.state === 'post') && state.dirty.size === 0) {
    body.innerHTML = '<p class="hint">The league phase is complete — the table shows the final standings. Enter what-if scorelines above to explore alternative outcomes.</p>';
    return;
  }
  if (!analysis) { body.innerHTML = '<p class="hint">No remaining Hearts fixture found.</p>'; return; }

  const { hScore, heartsMatch } = analysis;
  const home = esc(state.teams.get(heartsMatch.homeId).short);
  const away = esc(state.teams.get(heartsMatch.awayId).short);
  const scoreTxt = `${home} ${hScore.h}\u2013${hScore.a} ${away}`;

  let summary;
  if (analysis.status === 'out') {
    summary = `<span class="no">${scoreTxt}: Hearts finish below the line even if everything else goes their way — at least ${analysis.minAbove} teams would end above them. Eliminated.</span>`;
  } else if (analysis.status === 'safe') {
    summary = `<span class="yes">${scoreTxt}: Hearts are through to the knockout playoff whatever happens elsewhere.</span>`;
  } else {
    summary = `<span class="maybe">${scoreTxt}: Hearts can still reach the playoff. Best case leaves ${analysis.minAbove} teams above them — they can survive <strong>${analysis.slack}</strong> more team(s) finishing above. Below: what each match means.</span>`;
  }
  if (analysis.status !== 'out' && analysis.r16slack >= 0) {
    summary += ' <span class="yes">A top-8 finish (straight to the round of 16) is still mathematically open.</span>';
  } else if (analysis.status !== 'out') {
    summary += ' <span class="neutral">The top 8 is out of reach.</span>';
  }

  const decisive = analysis.items.filter(it => it.min !== it.max);
  const others = analysis.items.length - decisive.length;
  const rows = decisive.map(it => {
    const m = it.match;
    const name = `${esc(state.teams.get(m.homeId).short)} v ${esc(state.teams.get(m.awayId).short)}`;
    const good = esc(labelList(m, it.variants.filter(v => v.above === it.min)));
    const bad = esc(labelList(m, it.variants.filter(v => v.above === it.max)));
    const extra = it.max - it.min;
    return `<div class="perm-item"><span class="pm">${name}</span>
      <span class="good">Hearts want: ${good}</span>
      <span class="bad">danger: ${bad}${extra > 1 ? ' (+2 above)' : ''}</span></div>`;
  }).join('');

  body.innerHTML = `
    <p class="perm-summary">${summary}</p>
    <div class="perm-list">${rows}</div>
    ${others ? `<p class="perm-note">${others} other match${others === 1 ? '' : 'es'} can't affect Hearts' fate in this scenario.</p>` : ''}
    <p class="perm-note">Guidance uses one-goal winning margins and 0&ndash;0 draws; teams level on points are separated by goal difference, so exact scorelines can flip outcomes &mdash; test precise scores in the simulator above.${analysis.deadLevel ? ' At least one scenario produces a dead-level tie (decided by UEFA disciplinary points / club coefficient).' : ''}</p>`;
}

/* ---------------- orchestration ---------------- */

function render() {
  const table = currentTable();
  const analysis = analyze(state.permOutcome);

  // Preserve focus/caret in a score input while re-rendering (typing triggers render).
  const active = document.activeElement;
  const focusInfo = (active && active.matches && active.matches('#fixtures input'))
    ? { id: active.closest('.fixture').dataset.id, side: active.dataset.side, pos: active.selectionStart }
    : null;
  const othersOpen = document.querySelector('.other-fixtures')?.open;

  renderStatus(table);
  renderTable(table);
  renderFixtures(analysis);
  renderPerms(analysis);

  if (othersOpen) { const d = document.querySelector('.other-fixtures'); if (d) d.open = true; }

  if (focusInfo) {
    const el = document.querySelector(`.fixture[data-id="${focusInfo.id}"] input[data-side="${focusInfo.side}"]`);
    if (el) { el.focus(); try { el.setSelectionRange(focusInfo.pos, focusInfo.pos); } catch (_) {} }
  }
}

function setLastUpdated() {
  const el = $('#last-updated');
  el.textContent = (state.usingCache ? 'Cached data (offline) — ' : 'Data updated ') +
    (state.lastFetch ? state.lastFetch.toLocaleTimeString() : '');
}

function showError(msg) {
  $('#error-text').textContent = msg;
  $('#error-banner').hidden = false;
}
function hideError() { $('#error-banner').hidden = true; }

async function loadData(soft) {
  try {
    const json = await fetchScoreboard();
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), json })); } catch (_) {}
    state.usingCache = false;
    state.lastFetch = new Date();
    ingest(json);
    // baseline ranks from real results only (for ▲▼ drift)
    state.baselineRank = new Map(realTable().map(r => [r.id, r.rank]));
    hideError();
  } catch (err) {
    const cached = (() => { try { return JSON.parse(localStorage.getItem(CACHE_KEY)); } catch (_) { return null; } })();
    if (cached && cached.json) {
      state.usingCache = true;
      state.lastFetch = new Date(cached.at);
      if (!state.matches.length) {
        ingest(cached.json);
        state.baselineRank = new Map(realTable().map(r => [r.id, r.rank]));
      }
      showError(state.matches.length
        ? 'Live refresh failed — data may be stale.'
        : 'Live fetch failed — showing cached data.');
    } else if (!soft) {
      showError('Could not reach the data feed. Check your connection and retry.');
    }
    if (state.matches.length === 0) { setLastUpdated(); return; }
  }
  setLastUpdated();
  render();
}

/* ---------------- wire-up ---------------- */

$('#retry-btn').addEventListener('click', () => loadData(false));
$('#btn-clear-sims').addEventListener('click', () => { state.sims.clear(); state.dirty.clear(); render(); });

// Poll fast while matches are live, slower on a matchday, rarely otherwise;
// and never while the tab is hidden.
function pollDelay() {
  if (state.matches.some(m => m.state === 'in')) return 30_000;
  const today = new Date().toISOString().slice(0, 10);
  if (state.matches.some(m => m.date.slice(0, 10) === today)) return POLL_MS;
  return 15 * 60_000;
}

async function poll() {
  if (!document.hidden) await loadData(true);
  setTimeout(poll, pollDelay());
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) loadData(true); });

/* ---------------- live viewers (Cloudflare Durable Object) ---------------- */

const VIEWER_WS = 'wss://hearts-viewers.johnonline.workers.dev/';

function connectViewers() {
  let ws, pingTimer;
  try { ws = new WebSocket(VIEWER_WS); } catch (_) { return; }
  ws.onopen = () => {
    pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 45_000);
  };
  ws.onmessage = e => {
    try {
      const n = JSON.parse(e.data).viewers;
      if (typeof n === 'number') {
        $('#viewer-num').textContent = n;
        $('#viewer-pill').hidden = false;
      }
    } catch (_) {}
  };
  ws.onclose = () => {
    clearInterval(pingTimer);
    $('#viewer-pill').hidden = true;
    setTimeout(connectViewers, 5_000 + Math.random() * 5_000);
  };
  ws.onerror = () => ws.close();
}

connectViewers();
loadData(false).finally(() => setTimeout(poll, state.matches.length ? pollDelay() : POLL_MS));
