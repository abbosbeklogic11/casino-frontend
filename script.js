/**
 * Casino Stars – Mini App JavaScript  (v2 – complete)
 *
 * Architecture:
 *   - authenticate()  → POST /auth with Telegram initData → stores JWT
 *   - api()           → all subsequent requests with Bearer token
 *   - Each game sends actions and renders results from the backend response.
 *   - Balance is NEVER mutated client-side; always set via updateBalance(n).
 *   - Barrel animation ends deterministically at the server-chosen slot_index.
 */

'use strict';

// ─── Config ───────────────────────────────────────────────────────────────────
const API_BASE = (window.CASINO_API_BASE || 'http://localhost:8000').replace(/\/$/, '');

// ─── Global State ─────────────────────────────────────────────────────────────
const State = {
  token: null,
  user:  null,
  tab:   'barrel',
  barrel: { spinning: false },
  mines: {
    active:        false,
    bet:           0,
    minesCount:    5,
    revealedSafe:  [],
    multiplier:    1.0,
    potentialWin:  0,
    resumeChecked: false,
  },
  rps: { playing: false },
};

// ─── Sound Engine (Web Audio API – zero external files) ───────────────────────
const Audio = (() => {
  let ctx = null;
  const get = () => {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    return ctx;
  };
  const tone = (freq, dur, type = 'sine', vol = 0.22, delay = 0) => {
    try {
      const c = get(), o = c.createOscillator(), g = c.createGain();
      o.connect(g); g.connect(c.destination);
      o.type = type;
      o.frequency.setValueAtTime(freq, c.currentTime + delay);
      g.gain.setValueAtTime(vol, c.currentTime + delay);
      g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + delay + dur);
      o.start(c.currentTime + delay);
      o.stop(c.currentTime  + delay + dur + 0.05);
    } catch (_) {}
  };
  return {
    spin()    { [220,280,350,440,540].forEach((f,i) => tone(f,0.07,'sawtooth',0.12,i*0.055)); },
    win()     { [523,659,784,1047,1319].forEach((f,i) => tone(f,0.18,'sine',0.22,i*0.09)); },
    bigWin()  {
      [523,659,784,1047,1319,1568].forEach((f,i) => tone(f,0.22,'sine',0.28,i*0.08));
      setTimeout(()=>[1047,784,523].forEach((f,i)=>tone(f,0.3,'sine',0.18,i*0.12)),700);
    },
    lose()    { [320,260,200,160].forEach((f,i) => tone(f,0.2,'sawtooth',0.18,i*0.09)); },
    click()   { tone(900,0.03,'sine',0.08); },
    tile()    { tone(660,0.06,'sine',0.14); },
    mine()    { [150,120,90].forEach((f,i) => tone(f,0.25,'square',0.22,i*0.08)); },
    cashout() { [440,550,660,880,1100].forEach((f,i) => tone(f,0.14,'sine',0.2,i*0.07)); },
    tick()    { tone(1200,0.02,'sine',0.06); },
  };
})();

// ─── DOM helpers ──────────────────────────────────────────────────────────────
const $  = id  => document.getElementById(id);
const $$ = sel => document.querySelectorAll(sel);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const escHtml = s => String(s)
  .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

// ─── Toast notification ───────────────────────────────────────────────────────
let _tTimer = null;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(_tTimer);
  _tTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ─── Result banner ────────────────────────────────────────────────────────────
let _bTimer = null;
function showBanner(type, title, subtitle, amount, ms = 2400) {
  const el = $('result-banner');
  el.innerHTML = `
    <div class="banner-title banner-${type}">${title}</div>
    <div class="banner-subtitle">${subtitle}</div>
    ${amount != null ? `<div class="banner-amount banner-${type}">${amount}</div>` : ''}`;
  el.classList.add('show');
  clearTimeout(_bTimer);
  _bTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ─── Balance ──────────────────────────────────────────────────────────────────
function updateBalance(n) {
  if (!State.user) return;
  State.user.balance = n;
  const el = $('balance-amount');
  el.textContent = Number(n).toLocaleString();
  el.classList.remove('bump');
  void el.offsetWidth;   // force reflow → restart animation
  el.classList.add('bump');
}

// ─── API call ─────────────────────────────────────────────────────────────────
async function api(method, path, body = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (State.token) headers['Authorization'] = `Bearer ${State.token}`;
  const opts = { method, headers };
  if (body != null) opts.body = JSON.stringify(body);
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, opts);
  } catch (err) {
    throw new Error('Network error – is the backend running?');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
  return data;
}

// ─── Authentication ───────────────────────────────────────────────────────────
async function authenticate() {
  let initData = '';
  try {
    const tg = window.Telegram?.WebApp;
    if (tg?.initData) {
      initData = tg.initData;
      tg.ready();
      tg.expand();
    }
  } catch (_) {}

  if (!initData) {
    console.warn('[CasinoStars] No Telegram initData – trying dev_mode fallback');
    initData = 'dev_mode';
  }

  const data = await api('POST', '/auth', { init_data: initData });
  State.token = data.access_token;
  State.user  = data.user;

  // Non-blocking: log login
  api('POST', '/session', { action: 'login' }).catch(() => {});

  // Log exit on page close
  window.addEventListener('pagehide', () => {
    if (!State.token) return;
    try {
      navigator.sendBeacon(
        `${API_BASE}/session`,
        new Blob([JSON.stringify({ action: 'exit' })], { type: 'application/json' })
      );
    } catch (_) {}
  });
}

// ─── Tab navigation ───────────────────────────────────────────────────────────
function switchTab(tab) {
  State.tab = tab;
  $$('.nav-btn, .bottom-nav-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab)
  );
  $$('.game-panel').forEach(p =>
    p.classList.toggle('active', p.id === `panel-${tab}`)
  );
  if (tab === 'profile')     renderProfile();
  if (tab === 'leaderboard') loadLeaderboard(currentLbPeriod);
  if (tab === 'mines' && !State.mines.resumeChecked) resumeMinesCheck();
  Audio.click();
}

// ══════════════════════════════════════════════════════════════════════════════
//  BARREL GAME
// ══════════════════════════════════════════════════════════════════════════════

// Must exactly mirror backend config.py BARREL_SLOTS (same order, same counts)
const BARREL_POOL = [
  ...Array(22).fill('red'),
  ...Array(15).fill('green'),
  ...Array(8).fill('blue'),
  ...Array(1).fill('black'),
  ...Array(4).fill('gray'),
];  // length === 50

const SLOT_INFO = {
  red:   { icon: '🔴', label: 'Red',   mult: '0.56×',  cls: 'slot-red'   },
  green: { icon: '🟢', label: 'Green', mult: '0.78×',  cls: 'slot-green' },
  blue:  { icon: '🔵', label: 'Blue',  mult: '1.25×',  cls: 'slot-blue'  },
  black: { icon: '⭐', label: 'BLACK', mult: '10.93×', cls: 'slot-black' },
  gray:  { icon: '⬜', label: 'Miss',  mult: '0×',     cls: 'slot-gray'  },
};

const SLOT_W = 80; // px – matches CSS .barrel-slot { width: 80px }

function buildBarrelTrack() {
  const track = $('barrel-track');
  track.innerHTML = '';
  // 3 copies: [0-49] warm-up | [50-99] TARGET | [100-149] overflow
  for (let copy = 0; copy < 3; copy++) {
    BARREL_POOL.forEach(color => {
      const info = SLOT_INFO[color];
      const div  = document.createElement('div');
      div.className = `barrel-slot ${info.cls}`;
      div.innerHTML =
        `<span class="slot-icon">${info.icon}</span>` +
        `<span class="slot-label">${info.label}</span>` +
        `<span class="slot-mult">${info.mult}</span>`;
      track.appendChild(div);
    });
  }
}

/**
 * Animate the barrel to stop deterministically at `targetIdx` (0-49).
 * The middle copy of the track (slots 50-99) is the landing zone.
 */
function animateBarrel(targetIdx) {
  return new Promise(resolve => {
    const track     = $('barrel-track');
    const container = $('barrel-container');
    // Use clientWidth fallback in case offsetWidth returns 0 (panel hidden)
    const viewW  = container.offsetWidth || container.clientWidth || 320;
    const centre = viewW / 2 - SLOT_W / 2;

    // Exact pixel position that centres slot (50 + targetIdx) under the pointer
    const finalX = -((50 + targetIdx) * SLOT_W - centre);

    // 1. Snap to a position a few slots to the left (no transition)
    track.style.transition = 'none';
    track.style.transform  = `translateX(${-(4 * SLOT_W)}px)`;
    void track.offsetWidth; // flush

    // 2. Fast spin across ~30 slots (0.75 s)
    track.style.transition = 'transform 0.75s cubic-bezier(0.17,0.67,0.12,1.0)';
    track.style.transform  = `translateX(${-(32 * SLOT_W)}px)`;

    // 3. After fast phase, ease into final position (1.85 s) with tick sounds
    setTimeout(() => {
      [0, 180, 340, 480, 600, 700, 780, 840].forEach(ms =>
        setTimeout(() => Audio.tick(), ms)
      );
      track.style.transition = 'transform 1.85s cubic-bezier(0.22,1,0.36,1)';
      track.style.transform  = `translateX(${finalX}px)`;
      setTimeout(resolve, 1950);
    }, 800);
  });
}

async function spinBarrel() {
  if (State.barrel.spinning) return;
  const bet = parseInt($('barrel-bet').value) || 0;
  if (bet < 1)                  { toast('Enter a bet amount ⭐'); return; }
  if (bet > State.user.balance) { toast('Insufficient balance ⭐'); return; }

  State.barrel.spinning = true;
  $('barrel-spin-btn').disabled = true;
  Audio.spin();

  let result;
  try {
    result = await api('POST', '/game/play', { game: 'barrel', bet, game_data: {} });
  } catch (e) {
    toast(`Error: ${e.message}`);
    State.barrel.spinning = false;
    $('barrel-spin-btn').disabled = false;
    return;
  }

  const { slot_index, color } = result.gameDetails;
  await animateBarrel(slot_index);
  updateBalance(result.newBalance);

  if (result.result === 'win') {
    const big = result.multiplier >= 5;
    big ? Audio.bigWin() : Audio.win();
    showBanner(
      'win',
      big ? '🌟 BIG WIN!' : '✨ WIN!',
      `${SLOT_INFO[color]?.label ?? color} × ${result.multiplier}`,
      `+${Math.floor(result.winAmount).toLocaleString()} ⭐`,
      big ? 3200 : 2400
    );
  } else {
    Audio.lose();
    showBanner('loss', '💨 MISS', 'Better luck next spin!',
      `-${bet.toLocaleString()} ⭐`);
  }

  State.barrel.spinning = false;
  $('barrel-spin-btn').disabled = false;
}

// ══════════════════════════════════════════════════════════════════════════════
//  MINES GAME
// ══════════════════════════════════════════════════════════════════════════════

function buildMinesGrid() {
  const grid = $('mines-grid');
  grid.innerHTML = '';
  for (let i = 0; i < 25; i++) {
    const tile = document.createElement('div');
    tile.className   = 'mine-tile';
    tile.dataset.idx = i;
    tile.innerHTML   = '💎';
    tile.addEventListener('click', () => onMineTileClick(i));
    grid.appendChild(tile);
  }
}

const mineTile = idx => $('mines-grid').children[idx];

async function resumeMinesCheck() {
  State.mines.resumeChecked = true;
  try {
    const data = await api('GET', '/mines/state');
    if (!data.active) return;

    const m = State.mines;
    m.active       = true;
    m.bet          = data.bet;
    m.minesCount   = data.mines_count;
    m.revealedSafe = data.revealed_safe || [];
    m.multiplier   = data.current_multiplier;
    m.potentialWin = data.potential_win;

    m.revealedSafe.forEach(idx => {
      const t = mineTile(idx);
      if (t) { t.textContent = '⭐'; t.classList.add('revealed', 'safe'); }
    });

    syncMinesUI(true);
    toast('⚡ Resumed your active game!', 3000);
  } catch (_) {}
}

async function startMines() {
  const bet = parseInt($('mines-bet').value) || 0;
  if (bet < 1)                  { toast('Enter a bet amount ⭐'); return; }
  if (bet > State.user.balance) { toast('Insufficient balance ⭐'); return; }

  $('mines-start-btn').disabled = true;
  Audio.spin();

  try {
    const result = await api('POST', '/game/play', {
      game:      'mines',
      bet,
      game_data: { action: 'new_game', mines_count: State.mines.minesCount },
    });

    buildMinesGrid();

    const m = State.mines;
    m.active       = true;
    m.bet          = bet;
    m.revealedSafe = [];
    m.multiplier   = 1.0;
    m.potentialWin = 0;

    updateBalance(result.newBalance);
    syncMinesUI(true);
    toast(`Game started – ${m.minesCount} mines hidden! 💎`);
  } catch (e) {
    toast(`Error: ${e.message}`);
    $('mines-start-btn').disabled = false;
  }
}

async function onMineTileClick(idx) {
  const m = State.mines;
  if (!m.active)                    { toast('Start a game first!'); return; }
  if (m.revealedSafe.includes(idx)) return;

  const tile = mineTile(idx);
  if (!tile || tile.classList.contains('revealed')) return;
  tile.style.pointerEvents = 'none';

  let result;
  try {
    result = await api('POST', '/game/play', {
      game:      'mines',
      bet:       m.bet,
      game_data: { action: 'click', tile_index: idx },
    });
  } catch (e) {
    tile.style.pointerEvents = '';
    toast(`Error: ${e.message}`);
    return;
  }

  const gd = result.gameDetails;

  if (gd.is_mine) {
    // ── Hit a mine ──
    tile.textContent = '💣';
    tile.classList.add('revealed', 'mine');

    (gd.mine_positions || []).forEach(mIdx => {
      if (mIdx === idx) return;
      const mt = mineTile(mIdx);
      if (!mt) return;
      mt.textContent = '💣';
      mt.classList.add('revealed', 'show-mine', 'disabled');
      mt.style.pointerEvents = 'none';
    });

    m.active = false;
    syncMinesUI(false);
    Audio.mine();
    updateBalance(result.newBalance);
    showBanner('loss', '💣 BOOM!', 'You hit a mine',
      `-${m.bet.toLocaleString()} ⭐`);

  } else {
    // ── Safe reveal ──
    tile.textContent = '⭐';
    tile.classList.add('revealed', 'safe');

    m.revealedSafe = gd.revealed_safe ?? [...m.revealedSafe, idx];
    m.multiplier   = gd.current_multiplier  ?? m.multiplier;
    m.potentialWin = gd.potential_win        ?? 0;

    syncMinesUI(true);
    Audio.tile();
  }
}

async function cashoutMines() {
  const m = State.mines;
  if (!m.active)                  return;
  if (m.revealedSafe.length === 0) { toast('Reveal at least one tile first!'); return; }

  $('mines-cashout-btn').disabled = true;
  Audio.cashout();

  try {
    const result = await api('POST', '/game/play', {
      game:      'mines',
      bet:       m.bet,
      game_data: { action: 'cashout' },
    });

    (result.gameDetails.mine_positions || []).forEach(mIdx => {
      const mt = mineTile(mIdx);
      if (!mt) return;
      mt.textContent = '💣';
      mt.classList.add('revealed', 'show-mine', 'disabled');
      mt.style.pointerEvents = 'none';
    });

    m.active = false;
    syncMinesUI(false);
    updateBalance(result.newBalance);
    Audio.win();
    showBanner(
      'win', '💰 CASHED OUT!',
      `${result.multiplier.toFixed(2)}× multiplier`,
      `+${Math.floor(result.winAmount).toLocaleString()} ⭐`
    );
  } catch (e) {
    toast(`Error: ${e.message}`);
    $('mines-cashout-btn').disabled = false;
  }
}

function syncMinesUI(active) {
  const m = State.mines;
  $('mines-mult-value').textContent      = m.multiplier.toFixed(2) + '×';
  $('mines-potential-value').textContent = Math.floor(m.potentialWin).toLocaleString() + ' ⭐';

  $('mines-start-btn').disabled   = active;
  $('mines-cashout-btn').disabled = !active || m.revealedSafe.length === 0;

  $$('.mines-count-btn').forEach(b => {
    b.style.opacity       = active ? '0.35' : '';
    b.style.pointerEvents = active ? 'none' : '';
  });

  $$('#mines-grid .mine-tile').forEach(t => {
    if (t.classList.contains('revealed')) return;
    t.classList.toggle('disabled', !active);
    t.style.pointerEvents = active ? '' : 'none';
  });
}

// ══════════════════════════════════════════════════════════════════════════════
//  ROCK PAPER SCISSORS
// ══════════════════════════════════════════════════════════════════════════════

const RPS_ICON  = { rock: '✊', paper: '🖐️', scissors: '✌️' };
const RPS_BEATS = { rock: 'scissors', scissors: 'paper', paper: 'rock' };

async function playRPS(choice) {
  if (State.rps.playing) return;
  const bet = parseInt($('rps-bet').value) || 0;
  if (bet < 1)                  { toast('Enter a bet amount ⭐'); return; }
  if (bet > State.user.balance) { toast('Insufficient balance ⭐'); return; }

  State.rps.playing = true;
  $$('.rps-choice-btn').forEach(b => {
    b.disabled = true;
    b.classList.toggle('selected', b.dataset.choice === choice);
  });

  $('rps-player-icon').textContent   = '❓';
  $('rps-computer-icon').textContent = '❓';
  $('rps-outcome-text').textContent  = '';
  Audio.spin();

  let result;
  try {
    result = await api('POST', '/game/play', { game: 'rps', bet, game_data: { choice } });
  } catch (e) {
    toast(`Error: ${e.message}`);
    resetRPS();
    return;
  }

  const { player_choice: pc, computer_choice: cc, outcome } = result.gameDetails;

  await sleep(380);
  $('rps-player-icon').textContent = RPS_ICON[pc];
  $('rps-player-icon').classList.add('shake');

  await sleep(260);
  $('rps-computer-icon').textContent = RPS_ICON[cc];
  $('rps-computer-icon').classList.add('shake');

  await sleep(460);

  const outcomeEl = $('rps-outcome-text');
  if (outcome === 'win') {
    outcomeEl.textContent  = `${pc} beats ${cc}`;
    outcomeEl.style.color  = 'var(--gold)';
    Audio.win();
    showBanner('win', '🏆 YOU WIN!', `${pc} beats ${cc}`,
      `+${Math.floor(result.winAmount).toLocaleString()} ⭐`);
  } else if (outcome === 'loss') {
    outcomeEl.textContent  = `${cc} beats ${pc}`;
    outcomeEl.style.color  = 'var(--red)';
    Audio.lose();
    showBanner('loss', '💀 YOU LOSE', `${cc} beats ${pc}`,
      `-${bet.toLocaleString()} ⭐`);
  } else {
    outcomeEl.textContent  = "It's a draw!";
    outcomeEl.style.color  = 'var(--blue)';
    showBanner('tie', '🤝 TIE', "It's a draw!", 'Bet returned');
  }

  updateBalance(result.newBalance);
  setTimeout(resetRPS, 1700);
}

function resetRPS() {
  State.rps.playing = false;
  $$('.rps-choice-btn').forEach(b => { b.disabled = false; b.classList.remove('selected'); });
  $('rps-player-icon').classList.remove('shake');
  $('rps-computer-icon').classList.remove('shake');
}

// ══════════════════════════════════════════════════════════════════════════════
//  PROFILE
// ══════════════════════════════════════════════════════════════════════════════

async function renderProfile() {
  try {
    const data = await api('GET', '/user');
    Object.assign(State.user, data);

    $('profile-username').textContent = escHtml(data.username || 'Player');
    $('profile-balance').textContent  = Number(data.balance).toLocaleString() + ' ⭐';
    $('profile-wins').textContent     = Number(data.total_wins).toLocaleString();
    $('profile-losses').textContent   = Number(data.total_losses).toLocaleString();
    $('profile-games').textContent    = Number(data.total_games).toLocaleString();

    const profit = Math.floor(data.total_profit || 0);
    $('profile-profit').textContent  = (profit >= 0 ? '+' : '') + profit.toLocaleString() + ' ⭐';
    $('profile-profit').style.color  = profit >= 0 ? 'var(--green)' : 'var(--red)';

    const wr = data.total_games > 0
      ? ((data.total_wins / data.total_games) * 100).toFixed(1) : '0.0';
    $('profile-winrate').textContent = wr + '%';

  } catch (_) {
    toast('Could not load profile');
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  LEADERBOARD
// ══════════════════════════════════════════════════════════════════════════════

let currentLbPeriod = 'alltime';

async function loadLeaderboard(period) {
  currentLbPeriod = period;
  $$('.lb-tab').forEach(t => t.classList.toggle('active', t.dataset.period === period));
  $('lb-list').innerHTML = '<div class="lb-loading">Loading…</div>';

  try {
    const data  = await api('GET', `/leaderboard?period=${period}`);
    const myId  = State.user?.id;
    const MEDALS = ['🥇', '🥈', '🥉'];

    if (!data.leaders.length) {
      $('lb-list').innerHTML = '<div class="lb-empty">No games played yet.</div>';
      return;
    }

    $('lb-list').innerHTML = data.leaders.map(e => {
      const isMe   = e.user_id === myId;
      const profit = Math.floor(e.profit || 0);
      return `
        <div class="lb-entry${isMe ? ' lb-me' : ''}">
          <span class="lb-rank">${MEDALS[e.rank - 1] ?? e.rank}</span>
          <span class="lb-username">${escHtml(e.username)}${isMe ? ' 👈' : ''}</span>
          <span class="lb-profit" style="color:${profit >= 0 ? 'var(--gold)' : 'var(--red)'}">
            ${profit >= 0 ? '+' : ''}${profit.toLocaleString()} ⭐
          </span>
          <span class="lb-games">${e.total_games}g</span>
        </div>`;
    }).join('');
  } catch (_) {
    $('lb-list').innerHTML = '<div class="lb-error">⚠ Could not load leaderboard.</div>';
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  BET QUICK BUTTONS
// ══════════════════════════════════════════════════════════════════════════════

function hookBetQuick(prefix) {
  $$(`[data-${prefix}-bet]`).forEach(btn => {
    btn.addEventListener('click', () => {
      const input   = $(`${prefix}-bet`);
      if (!input) return;
      const current = parseInt(input.value) || 0;
      const val     = btn.dataset[`${prefix}Bet`];
      let next;
      if      (val === 'max')  next = State.user.balance;
      else if (val === 'half') next = Math.max(1, Math.floor(State.user.balance / 2));
      else if (val === 'x2')   next = current * 2;
      else                     next = current + parseInt(val);
      input.value = Math.min(Math.max(1, next), State.user.balance);
    });
  });
}

// ══════════════════════════════════════════════════════════════════════════════
//  INIT
// ══════════════════════════════════════════════════════════════════════════════

async function init() {
  buildBarrelTrack();
  buildMinesGrid();

  try {
    await authenticate();
  } catch (e) {
    $('loading-overlay').innerHTML = `
      <div class="loading-logo">⭐ Casino Stars</div>
      <div style="color:var(--red);text-align:center;padding:24px;max-width:300px">
        <div style="font-size:2rem;margin-bottom:8px">⚠️</div>
        <strong>Authentication failed</strong><br>
        <span style="color:var(--text-muted);font-size:0.85rem">${escHtml(e.message)}</span>
        <br><br>
        <span style="color:var(--text-muted);font-size:0.78rem">
          Open via the Telegram bot, or set <code>DEBUG=true</code>
          in your backend <code>.env</code> for local testing.
        </span>
      </div>`;
    return;
  }

  $('balance-amount').textContent = Number(State.user.balance).toLocaleString();

  // Hide loader
  const ov = $('loading-overlay');
  ov.classList.add('hidden');
  setTimeout(() => ov.remove(), 500);

  // ── Barrel ─────────────────────────────────────────────────────────────────
  $('barrel-spin-btn').addEventListener('click', spinBarrel);
  hookBetQuick('barrel');
  hookBetQuick('mines');
  hookBetQuick('rps');

  // ── Mines ──────────────────────────────────────────────────────────────────
  $('mines-start-btn').addEventListener('click', startMines);
  $('mines-cashout-btn').addEventListener('click', cashoutMines);
  $$('.mines-count-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (State.mines.active) return;
      State.mines.minesCount = parseInt(btn.dataset.mines);
      $$('.mines-count-btn').forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
    });
  });

  // ── RPS ────────────────────────────────────────────────────────────────────
  $$('.rps-choice-btn').forEach(btn =>
    btn.addEventListener('click', () => playRPS(btn.dataset.choice))
  );

  // ── Navigation ─────────────────────────────────────────────────────────────
  $$('.nav-btn, .bottom-nav-btn').forEach(btn =>
    btn.addEventListener('click', () => switchTab(btn.dataset.tab))
  );

  // ── Leaderboard tabs ───────────────────────────────────────────────────────
  $$('.lb-tab').forEach(t =>
    t.addEventListener('click', () => loadLeaderboard(t.dataset.period))
  );

  // ── Default tab ────────────────────────────────────────────────────────────
  switchTab('barrel');
}

document.addEventListener('DOMContentLoaded', init);
