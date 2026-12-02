// 입찰 오목 화면과 진행: 한 화면 2인, 컴퓨터 대전, 온라인 1:1(방장/참가자)
import * as R from './rules.js';
import { aiSelect, aiBid } from './ai.js';
import { HostLink, GuestLink, makeRoomCode, normalizeCode, peerAvailable } from './net.js';

const { B, W, other, sum, colorName: cn } = R;
const $ = id => document.getElementById(id);
const mq = q => !!(window.matchMedia && window.matchMedia(q).matches);
const RM = mq('(prefers-reduced-motion: reduce)');
const COARSE = mq('(pointer: coarse)');
const GAP = 40, PAD = 42, RAD = 18;
const PROTO = 2; // 온라인 통신 버전: 방장과 참가자가 다르면 새로고침을 안내한다 (통신 방식을 바꾸면 올릴 것)
const PREFS_KEY = 'bid-omok:prefs:v1', HOST_KEY = 'bid-omok:host:', SECRET_KEY = 'bid-omok:secret:', CID_KEY = 'bid-omok:cid';
const svg = $('board');

const A = {
  mode: 'local',             // local | ai | online
  S: null,                   // 게임 상태 (온라인에서는 방장이 원본)
  human: B,                  // 컴퓨터 대전에서 내 돌
  local: { queue: [], bidder: 0, bidIndex: 0, curtain: false },
  draft: [0, 0, 0], draftKey: '',
  // 온라인
  role: null,                // host | guest
  me: B, code: '', link: null,
  conn: 'idle',              // idle | waiting | connecting | open | lost | noroom | full | error
  ready: false, guestSeen: false, placeholder: false, slow: false,
  secret: null,              // 내 봉인 입찰 {gid, round, bids, salt, hash}
  openSent: '', uncommitSent: '', verify: '', verifiedKey: '',
  // 시간 제한
  offset: 0,                 // 참가자: 방장 시계 - 내 시계
  pausedAt: null, pauses: new Set(),
  lastSeen: 0, lastPing: 0,  // 연결 확인 신호
};
window.bidOmok = A; // 브라우저 콘솔에서 상태를 볼 수 있게

let timers = [], aiBusy = false, hoverCell = -1, flashTimer = null, startSet = new Set(), builtSize = 0;
const justPlaced = new Set();

/* ---------- 저장소 ---------- */
function area(kind) { try { return kind === 'session' ? window.sessionStorage : window.localStorage; } catch (e) { return null; } }
const store = {
  get(k, kind) { try { const a = area(kind); return a ? JSON.parse(a.getItem(k) || 'null') : null; } catch (e) { return null; } },
  set(k, v, kind) { try { const a = area(kind); if (a) a.setItem(k, JSON.stringify(v)); } catch (e) { /* 저장 불가 */ } },
  del(k, kind) { try { const a = area(kind); if (a) a.removeItem(k); } catch (e) { /* 저장 불가 */ } },
};
function loadPrefs() {
  const p = store.get(PREFS_KEY) || {};
  return { mode: ['online', 'local', 'ai'].includes(p.mode) ? p.mode : 'online', human: p.human === W ? W : B, rules: R.sanitizeRules(p.rules) };
}
function cleanupHosts() {
  try {
    const ls = window.localStorage, old = Date.now() - 3 * 864e5;
    for (let i = ls.length - 1; i >= 0; i--) {
      const k = ls.key(i);
      if (k && k.startsWith(HOST_KEY)) { const v = store.get(k); if (!v || !v.t || v.t < old) ls.removeItem(k); }
    }
  } catch (e) { /* 저장 불가 */ }
}
function clientId() {
  let id = store.get(CID_KEY, 'session');
  if (!id) { id = R.randomSalt().slice(0, 12); store.set(CID_KEY, id, 'session'); }
  return id;
}
function setUrl(q) { try { history.replaceState(null, '', location.pathname + q); } catch (e) { /* ignore */ } }
const shareLink = () => location.origin + location.pathname + '?room=' + A.code;

/* ---------- 공통 도우미 ---------- */
function later(fn, ms) { const t = setTimeout(() => { timers = timers.filter(x => x !== t); fn(); }, ms); timers.push(t); }
function clearTimers() { timers.forEach(clearTimeout); timers = []; aiBusy = false; }
const st = (p, cls) => `<span class="st ${p === B ? 'b' : 'w'} ${cls || ''}" aria-hidden="true"></span>`;
const cname = i => R.cellName(A.S.n, i);
const px = i => PAD + (i % A.S.n) * GAP;
const py = i => PAD + Math.floor(i / A.S.n) * GAP;
const isAI = p => A.mode === 'ai' && p !== A.human;
const meTag = p => (A.mode === 'online' && p === A.me ? '(나)' : '');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function setHTML(el, html) { if (el._h !== html) { el.innerHTML = html; el._h = html; } }
function whoLabel(p) {
  if (A.mode === 'ai') return p === A.human ? '나' : '컴퓨터';
  if (A.mode === 'online') return p === A.me ? '나' : (A.role === 'host' && !A.guestSeen ? '입장 대기' : '상대');
  return p === B ? '1P' : '2P';
}
function flash(msg, ok) {
  const el = $('flash');
  el.textContent = msg; el.className = 'flash' + (ok ? ' ok' : ''); el.hidden = !msg;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

/* ---------- 게임 시작 ---------- */
function resetRoundUI() {
  A.local = { queue: [], bidder: 0, bidIndex: 0, curtain: false };
  A.draft = [0, 0, 0]; A.draftKey = '';
}
function leaveOnline() {
  if (A.link) A.link.destroy();
  Object.assign(A, { link: null, role: null, code: '', conn: 'idle', ready: false, guestSeen: false, placeholder: false, slow: false,
    secret: null, openSent: '', uncommitSent: '', verify: '', verifiedKey: '', offset: 0, pausedAt: null, pauses: new Set(), lastSeen: 0, lastPing: 0, guestCid: '', verMismatch: false, relaying: false, relayReason: '', forceRelay: false });
}
function startOffline(mode, human, rules) {
  clearTimers(); leaveOnline();
  A.mode = mode; A.human = human; A.me = human;
  A.S = R.newGame(rules);
  arm('select');
  resetRoundUI(); justPlaced.clear();
  setUrl('');
  render();
}
function startHost(me, rules, resume) {
  clearTimers(); leaveOnline();
  A.mode = 'online'; A.role = 'host'; A.me = me;
  A.code = resume ? resume.code : makeRoomCode();
  A.S = resume ? resume.S : R.newGame(rules);
  A.secret = resume ? resume.secret || null : null;
  A.guestSeen = !!(resume && resume.guestSeen);
  A.conn = A.guestSeen ? 'lost' : 'waiting';
  A.S.rules = R.sanitizeRules(A.S.rules);
  A.S.timeouts = A.S.timeouts || { sel: false, 1: false, 2: false };
  // 새로고침으로 이어서 할 때는 상대가 다시 붙을 때까지 시간을 멈춘다
  if (A.guestSeen && A.S.deadline != null) { A.pausedAt = (resume && resume.t) || Date.now(); A.pauses.add('guest'); }
  resetRoundUI(); justPlaced.clear();
  setUrl('?host=' + A.code);
  if (A.S.phase === 'reveal') R.finishRound(A.S); // 공개 도중 새로고침했다면 마저 공개
  persistHost();
  A.link = new HostLink(A.code, {
    // 직접 연결이나 중계 중 하나라도 준비되면 방이 열린 것
    onReady: () => { A.ready = true; if (A.conn === 'error') A.conn = A.guestSeen ? 'lost' : 'waiting'; render(); },
    onMessage: m => { onHostMessage(m); },
    onGuestLeft: () => { markGuestLost(); },
    canReplace: cid => cid === A.guestCid || A.conn !== 'open',
    onError: () => { if (A.ready) return; A.conn = A.guestSeen ? 'lost' : 'error'; render(); },
  });
  A.link.start();
  render();
}
function startGuest(code, forceRelay) {
  clearTimers(); leaveOnline();
  A.mode = 'online'; A.role = 'guest'; A.code = code; A.me = W;
  A.S = R.newGame(R.RULE_DEFAULTS); A.placeholder = true; A.conn = 'connecting';
  A.secret = store.get(SECRET_KEY + code, 'session');
  A.forceRelay = !!forceRelay;
  resetRoundUI(); justPlaced.clear();
  setUrl('?room=' + code + (A.forceRelay ? '&relay=1' : ''));
  A.link = new GuestLink(code, clientId(), {
    onOpen: () => { A.slow = false; render(); },
    onRelay: reason => { A.relaying = true; A.relayReason = reason; A.slow = false; render(); },
    onStuck: () => { if (A.placeholder) { A.conn = 'stuck'; render(); } },
    onMessage: m => { onGuestMessage(m); },
    onClose: () => { A.conn = 'lost'; render(); },
    onNoRoom: () => { A.conn = 'noroom'; render(); },
    onFull: () => { A.conn = 'full'; render(); },
    onSlow: () => { A.slow = true; render(); },
    onError: () => { if (A.placeholder) { A.conn = 'error'; render(); } },
  }, PROTO, { forceRelay: A.forceRelay });
  A.link.start();
  render();
}
function rematch() {
  const rules = A.S.rules;
  clearTimers(); resetRoundUI(); justPlaced.clear();
  if (A.mode === 'online') { A.me = other(A.me); A.secret = null; } // 온라인은 흑백을 바꿔서 다시
  A.S = R.newGame(rules);
  if (A.mode !== 'online' || A.conn === 'open') arm('select');
  sync();
}

/* ---------- 온라인 메시지 ---------- */
function persistHost() {
  if (A.role === 'host' && A.code) store.set(HOST_KEY + A.code, { code: A.code, S: A.S, me: A.me, secret: A.secret, guestSeen: A.guestSeen, t: Date.now() });
}
function sendState() { if (A.link && A.role === 'host') A.link.send({ t: 'state', S: A.S, you: other(A.me), now: Date.now(), proto: PROTO }); }
function notify(p, text, rebid) {
  if (p === A.me) { flash(text); return; }
  if (A.link) A.link.send({ t: 'notice', text, rebid: !!rebid });
}
function markGuestLost() {
  if (A.conn === 'lost') return;
  A.conn = 'lost';
  pause('guest');
  persistHost();
  render();
}
async function onHostMessage(m) {
  if (!m || typeof m !== 'object') return;
  A.lastSeen = Date.now();
  if (m.t === 'bye') { markGuestLost(); return; }
  if (m.t === 'ping') {
    // 신호가 잠깐 끊겼다가 같은 연결로 돌아온 경우
    if (A.conn === 'lost' && A.guestSeen) { A.conn = 'open'; resume('guest'); sendState(); persistHost(); render(); }
    return;
  }
  if (m.t === 'hello') {
    const first = !A.guestSeen;
    A.guestSeen = true; A.conn = 'open';
    if (typeof m.cid === 'string') A.guestCid = m.cid;
    A.verMismatch = m.proto !== PROTO;
    resume('guest');
    if (first && A.S.deadline == null && A.S.phase === 'select') arm('select'); // 상대가 들어온 순간부터 1라운드 시간 시작
    sendState(); persistHost(); render();
    return;
  }
  if (m.t === 'act' && m.action && typeof m.action === 'object') await engineApply(m.action, other(A.me));
}
function onGuestMessage(m) {
  if (!m || typeof m !== 'object') return;
  A.lastSeen = Date.now();
  if (m.t === 'bye') { A.conn = 'lost'; if (A.link) A.link.reset(1500); render(); return; }
  if (m.t === 'ping') { if (A.conn === 'lost' && !A.placeholder) { A.conn = 'open'; render(); } return; }
  if (m.t === 'state' && m.S && Array.isArray(m.S.board)) {
    const prev = A.S, S = m.S;
    if (!A.placeholder && prev && prev.gid === S.gid && prev.n === S.n) {
      for (let i = 0; i < S.board.length; i++) if (!prev.board[i] && S.board[i]) justPlaced.add(i);
    }
    if (!prev || prev.gid !== S.gid) { A.verify = ''; A.verifiedKey = ''; }
    A.S = S; A.me = m.you === B ? B : W; A.placeholder = false; A.conn = 'open'; A.slow = false;
    if (typeof m.now === 'number') A.offset = m.now - Date.now();
    A.verMismatch = m.proto !== PROTO;
    render();
    guestFollowUp();
  } else if (m.t === 'notice') {
    if (m.rebid) { A.secret = null; A.openSent = ''; store.del(SECRET_KEY + A.code, 'session'); }
    if (m.text) flash(m.text);
    render();
  }
}
// 참가자 쪽 자동 처리: 봉인값 재전송, 공개, 방장 입찰 검증
async function guestFollowUp() {
  const S = A.S, me = A.me, opp = other(me), key = S.gid + ':' + S.round;
  const sec = A.secret && A.secret.gid === S.gid && A.secret.round === S.round ? A.secret : null;
  if (S.phase === 'bid' && !S.bids[me]) {
    if (!S.commits[me] && sec) {
      A.link && A.link.send({ t: 'act', action: { type: 'commit', hash: sec.hash } }); // 연결이 끊겨 못 갔을 수 있음
    } else if (S.commits[me] && !sec) {
      if (A.uncommitSent !== key) {
        A.uncommitSent = key;
        A.link && A.link.send({ t: 'act', action: { type: 'uncommit' } });
        flash('새로고침으로 봉인한 입찰을 잃어 다시 입찰합니다.');
      }
    } else if (S.commits[me] && S.commits[opp] && A.openSent !== key) {
      A.openSent = key;
      A.link && A.link.send({ t: 'act', action: { type: 'open', bids: sec.bids, salt: sec.salt } });
    }
  }
  if (S.bids[opp] && S.salts[opp] && S.commits[opp]) {
    const vk = S.gid + ':' + S.round + ':' + S.commits[opp];
    if (A.verifiedKey !== vk) {
      A.verifiedKey = vk;
      const ok = (await R.hashBid(S.bids[opp], S.salts[opp])) === S.commits[opp];
      if (!ok) { A.verify = `${S.round}라운드에서 상대 입찰이 봉인했던 값과 다릅니다.`; render(); }
    }
  }
}

/* ---------- 진행 엔진 (한 화면·컴퓨터 대전, 온라인 방장) ---------- */
async function act(action, from) {
  if (A.mode === 'online') {
    if (A.role === 'guest') {
      if (action.type === 'sel' && A.S) { A.S.sel = action.cells.slice(); render(); }
      if (A.link) A.link.send({ t: 'act', action });
      return;
    }
    from = A.me;
  }
  await engineApply(action, from);
}
async function engineApply(a, from) {
  const S = A.S;
  if (!S || !a || (from !== B && from !== W)) return;
  let ok = false;
  switch (a.type) {
    case 'sel':
      if (S.phase === 'select' && from === S.selector && R.isPartialSelection(S, a.cells)) { S.sel = a.cells.slice(); ok = true; }
      break;
    case 'start':
      if (from === S.selector && R.startAuction(S)) { ok = true; onAuctionStart(); }
      break;
    case 'bid':
      if (A.mode !== 'online' && R.placeBid(S, from, a.bids)) { ok = true; if (A.mode === 'local') nextLocalBidder(); }
      break;
    case 'commit':
      ok = R.commitBid(S, from, a.hash);
      break;
    case 'open': {
      const r = await R.openBid(S, from, a.bids, a.salt);
      if (r === true) ok = true;
      else if (r === 'bad' && S.phase === 'bid' && !S.bids[from]) {
        S.commits[from] = null; ok = true;
        notify(from, '입찰을 확인하지 못해 다시 입찰해야 합니다.', true);
      }
      break;
    }
    case 'uncommit':
      if (S.phase === 'bid' && S.commits[from] && !S.bids[from]) { S.commits[from] = null; ok = true; }
      break;
    case 'next':
      if (R.advanceRound(S)) { ok = true; resetRoundUI(); if (S.phase === 'select') arm('select'); }
      break;
    case 'rematch':
      if (S.phase === 'over') { rematch(); return; }
      break;
  }
  if (ok) await pump();
}
function onAuctionStart() {
  const S = A.S;
  A.draft = [0, 0, 0];
  if (A.mode === 'local') S.deadline = null; // 한 화면 2인은 각자 입력 화면을 연 순간부터 잰다
  else arm('bid');
  if (A.mode === 'ai') { const ai = other(A.human); R.placeBid(S, ai, aiBid(S, ai)); }
  else if (A.mode === 'local') { A.local.queue = [S.selector, other(S.selector)]; A.local.bidIndex = 0; nextLocalBidder(); }
  else { A.secret = null; }
}
function nextLocalBidder() {
  const L = A.local;
  A.S.deadline = null;
  L.bidder = L.queue.length ? L.queue.shift() : 0;
  if (L.bidder) { L.bidIndex++; L.curtain = true; A.draft = [0, 0, 0]; }
}
// 상태가 바뀐 뒤 자동으로 이어지는 단계
async function pump() {
  const S = A.S;
  if (S.phase === 'bid' && A.mode === 'online') {
    const opp = other(A.me), sec = A.secret;
    // 방장은 참가자가 공개한 뒤에 자기 입찰을 공개 (이미 해시로 봉인했으므로 바꿀 수 없음)
    if (S.commits[A.me] && S.commits[opp] && S.bids[opp] && !S.bids[A.me] && sec && sec.gid === S.gid && sec.round === S.round) {
      await R.openBid(S, A.me, sec.bids, sec.salt);
    }
  }
  if (S.phase === 'bid' && S.bids[B] && S.bids[W]) {
    S.deadline = null;
    R.resolveAuction(S);
    sync();
    runReveal();
    return;
  }
  sync();
}
function runReveal() {
  const step = () => {
    const S = A.S;
    if (S.phase !== 'reveal') return;
    if (S.revealed < 3) { justPlaced.add(R.revealNext(S)); sync(); later(step, RM ? 80 : 800); }
    else { R.finishRound(S); sync(); }
  };
  later(step, RM ? 80 : 450);
}
function sync() {
  if (A.mode === 'online' && A.role === 'host') { sendState(); persistHost(); }
  render();
}
function maybeAI() {
  const S = A.S;
  if (A.mode !== 'ai' || !S || S.phase !== 'select' || !isAI(S.selector) || aiBusy) return;
  aiBusy = true;
  const ai = S.selector;
  later(() => {
    S.sel = aiSelect(S, ai);
    render();
    later(() => { aiBusy = false; engineApply({ type: 'start' }, ai); }, RM ? 150 : 900);
  }, RM ? 150 : 650);
}

/* ---------- 내 기기에서 할 수 있는 일 ---------- */
function canSelectNow() {
  const S = A.S;
  if (!S || S.phase !== 'select' || A.placeholder) return false;
  if (A.mode === 'online') return !(A.role === 'host' && !A.guestSeen) && S.selector === A.me;
  if (A.mode === 'ai') return S.selector === A.human;
  return true;
}
function myBidder() {
  const S = A.S;
  if (!S || S.phase !== 'bid' || A.placeholder) return 0;
  if (A.mode === 'local') return A.local.bidder;
  if (A.mode === 'ai') return S.bids[A.human] ? 0 : A.human;
  if (S.commits[A.me]) return 0;
  if (A.secret && A.secret.gid === S.gid && A.secret.round === S.round) return 0; // 봉인값 전송 중
  return A.me;
}
function onCellClick(i) {
  const S = A.S;
  if (!canSelectNow()) return;
  const r = R.toggleCell(S, S.sel, i);
  if (r.error) { flash(r.error); return; }
  act({ type: 'sel', cells: r.sel }, S.selector);
}
function readDraft() {
  return [0, 1, 2].map(k => { const el = $('bid' + k); return el ? R.clampInt(el.value, 0, 999999, 0) : (A.draft[k] || 0); });
}
function updateBidSummary() {
  const box = $('bidSum'), p = myBidder();
  if (!box || !p) return;
  const d = readDraft(), tot = sum(d), have = A.S.coins[p], over = tot > have;
  A.draft = d;
  if (over) box.innerHTML = `<span class="err">합계 ${tot}: 가진 코인 ${have}개를 넘습니다.</span>`;
  else {
    const left = have - tot, c = R.carryOf(left);
    box.innerHTML = `합계 <b>${tot}</b> / 보유 <b>${have}</b> · 남는 <b>${left}</b> → 이월 <b>${c}</b> · 다음 라운드 <b>${R.nextCoins(A.S.rules, c)}</b>코인`;
  }
  const btn = $('btnSeal');
  if (btn) btn.disabled = over;
}
function stepBid(k, d) {
  const inp = $('bid' + k), p = myBidder();
  if (!inp || !p) return;
  const cur = readDraft();
  if (d > 0 && sum(cur) + d > A.S.coins[p]) { flash('가진 코인을 넘겨 걸 수 없습니다.'); return; }
  inp.value = Math.max(0, cur[k] + d);
  updateBidSummary();
}
function focusBid() { if (COARSE) return; setTimeout(() => { const el = $('bid0'); if (el) { el.focus(); el.select(); } }, 30); }
async function seal(auto) {
  const S = A.S, p = myBidder();
  if (!p || (A.mode === 'local' && A.local.curtain)) return;
  let d = readDraft();
  if (sum(d) > S.coins[p]) {
    if (!auto) { flash('입찰 합계가 가진 코인보다 많습니다.'); return; }
    d = [0, 0, 0]; // 시간 초과인데 합계가 넘치면 0으로
  }
  if (A.mode === 'online') {
    const btn = $('btnSeal'); if (btn) btn.disabled = true;
    const salt = R.randomSalt(), hash = await R.hashBid(d, salt);
    A.secret = { gid: S.gid, round: S.round, bids: d, salt, hash };
    if (A.role === 'guest') store.set(SECRET_KEY + A.code, A.secret, 'session');
    A.draft = [0, 0, 0];
    await act({ type: 'commit', hash });
    render();
  } else {
    await act({ type: 'bid', bids: d }, p);
  }
}

/* ---------- 시간 제한 ---------- */
// 마감 시각은 진행을 맡은 기기(혼자 하는 모드는 내 기기, 온라인은 방장)의 시계로 S.deadline에 담는다.
const GRACE = 6000;       // 온라인: 참가자 기기의 자동 봉인이 도착하기를 기다리는 여유
const PING_MS = 2000;     // 연결 확인 신호 간격
const SILENT_MS = 7000;   // 이만큼 신호가 없으면 끊긴 것으로 본다
const MAX_PAUSE = 120000; // 상대가 끊겨도 시간은 최대 2분까지만 멈춘다
const fired = new Set();
const isEngine = () => A.mode !== 'online' || A.role === 'host';
function arm(kind) {
  const S = A.S, sec = kind === 'select' ? S.rules.selectSec : S.rules.bidSec;
  S.deadline = sec ? Date.now() + sec * 1000 : null;
  S.deadlineSpan = sec * 1000;
  if (A.pausedAt != null) A.pausedAt = Date.now(); // 멈춘 상태에서 새로 걸면 지금부터 멈춘 것으로
}
function pause(reason) {
  if (!A.pauses.size) A.pausedAt = Date.now();
  A.pauses.add(reason);
}
function resume(reason) {
  if (!A.pauses.delete(reason) || A.pauses.size) return;
  if (A.S && A.S.deadline != null && A.pausedAt != null) A.S.deadline += Date.now() - A.pausedAt;
  A.pausedAt = null;
}
function timerState() {
  const S = A.S;
  if (!S || S.deadline == null || A.placeholder || (S.phase !== 'select' && S.phase !== 'bid')) return null;
  if (A.mode === 'online' && A.role === 'host' && !A.guestSeen) return null;
  const enginePaused = A.pausedAt != null;
  const guestPaused = A.role === 'guest' && A.conn !== 'open';
  const now = enginePaused ? A.pausedAt : Date.now() + A.offset;
  return { rem: S.deadline - now, span: S.deadlineSpan || 60000, paused: enginePaused || guestPaused };
}
function updateTimers() {
  const t = timerState();
  document.querySelectorAll('[data-timer]').forEach(el => {
    el.hidden = !t;
    if (!t) return;
    const secs = Math.max(0, Math.ceil(t.rem / 1000));
    el.classList.toggle('urgent', !t.paused && secs <= 10);
    el.classList.toggle('paused', t.paused);
    const num = el.querySelector('.timer-num');
    if (num) num.textContent = t.paused ? '멈춤' : `${secs}초`;
    const bar = el.querySelector('.timer-bar i');
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, (t.rem / t.span) * 100))}%`;
  });
}
function heartbeat() {
  if (A.mode !== 'online' || !A.link) return;
  const now = Date.now();
  if (now - A.lastPing >= PING_MS) { A.lastPing = now; A.link.send({ t: 'ping' }); }
  if (A.role === 'host') {
    if (A.conn === 'open' && A.lastSeen && now - A.lastSeen > SILENT_MS) markGuestLost();
    if (A.pauses.has('guest') && A.pausedAt != null && now - A.pausedAt > MAX_PAUSE) { resume('guest'); persistHost(); render(); }
  } else if (A.conn === 'open' && !A.placeholder && A.lastSeen && now - A.lastSeen > SILENT_MS) {
    A.conn = 'lost';
    A.link.reset(500); // 방장 쪽 연결이 죽었을 수 있으니 새로 붙는다
    render();
  }
}
function tick() {
  const S = A.S;
  heartbeat();
  updateTimers();
  const t = timerState();
  if (!t || t.paused || t.rem > 0) return;
  const key = `${S.gid}:${S.round}:${S.phase}:${S.deadline}`;
  // 내 입찰은 내 기기에서 자동 봉인: 입력해 둔 금액 그대로, 가진 코인을 넘으면 0
  if (S.phase === 'bid' && myBidder() && !(A.mode === 'local' && A.local.curtain) && !fired.has(key + ':seal')) {
    fired.add(key + ':seal');
    flash('입찰 시간이 끝나 입력해 둔 금액으로 자동 봉인했습니다.');
    seal(true);
  }
  if (!isEngine()) return;
  if (S.phase === 'select' && !fired.has(key + ':select')) { fired.add(key + ':select'); autoSelect(); }
  if (S.phase === 'bid' && A.mode === 'online' && t.rem < -GRACE && !fired.has(key + ':forfeit')) { fired.add(key + ':forfeit'); forfeitGuest(); }
}
function notifyAll(text) {
  flash(text);
  if (A.mode === 'online' && A.link) A.link.send({ t: 'notice', text });
}
function autoSelect() {
  const S = A.S;
  if (S.phase !== 'select') return;
  const t = R.pickTriple(S, S.sel);
  if (!t) return;
  S.sel = t;
  S.timeouts = S.timeouts || { sel: false, 1: false, 2: false };
  S.timeouts.sel = true;
  if (R.startAuction(S)) {
    onAuctionStart();
    notifyAll(`${cn(S.selector)}의 칸 선택 시간이 끝나 남은 칸을 무작위로 골랐습니다.`);
    pump();
  }
}
// 온라인 방장: 마감이 지나도 참가자 봉인이 오지 않으면 이번 라운드는 0코인
async function forfeitGuest() {
  const S = A.S, g = other(A.me);
  if (S.phase !== 'bid' || S.bids[g]) return;
  S.bids[g] = [0, 0, 0]; S.salts[g] = null;
  if (!S.commits[g]) S.commits[g] = 'timeout';
  S.timeouts = S.timeouts || { sel: false, 1: false, 2: false };
  S.timeouts[g] = true;
  notify(g, '입찰 시간 안에 봉인이 도착하지 않아 이번 라운드는 0코인으로 처리했습니다.');
  await pump();
}
const timerHtml = label => `<div class="timer" data-timer hidden><span class="timer-label">${label}</span><div class="timer-bar"><i></i></div><span class="timer-num"></span></div>`;

/* ---------- 판 그리기 ---------- */
function buildBoardSvg(n) {
  const size = PAD * 2 + (n - 1) * GAP, end = PAD + (n - 1) * GAP;
  let h = `<defs>
    <linearGradient id="wood" x1="0" y1="0" x2="1" y2="1"><stop offset="0" style="stop-color:var(--wood-hi)"/><stop offset="1" style="stop-color:var(--wood-lo)"/></linearGradient>
    <radialGradient id="sheen" cx="28%" cy="20%" r="85%"><stop offset="0" stop-color="#fff" stop-opacity=".26"/><stop offset=".65" stop-color="#fff" stop-opacity="0"/></radialGradient>
    <filter id="grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.0035 0.11" numOctaves="3" seed="11"/><feColorMatrix type="matrix" values="0 0 0 0 .36  0 0 0 0 .2  0 0 0 0 .07  1.3 0 0 0 -.55"/></filter>
    <clipPath id="boardClip"><rect width="${size}" height="${size}" rx="12"/></clipPath>
    <radialGradient id="gB" cx="36%" cy="30%" r="70%"><stop offset="0" stop-color="#8a8a8a"/><stop offset=".38" stop-color="#2a2a2a"/><stop offset="1" stop-color="#040404"/></radialGradient>
    <radialGradient id="gW" cx="36%" cy="30%" r="75%"><stop offset="0" stop-color="#ffffff"/><stop offset=".6" stop-color="#eeede7"/><stop offset="1" stop-color="#bcb7aa"/></radialGradient>
  </defs>
  <rect width="${size}" height="${size}" rx="12" fill="url(#wood)"/>
  <g clip-path="url(#boardClip)"><rect width="${size}" height="${size}" filter="url(#grain)" opacity=".5"/></g>
  <rect width="${size}" height="${size}" rx="12" fill="url(#sheen)"/>
  <g class="grid">`;
  for (let k = 0; k < n; k++) {
    const p = PAD + k * GAP;
    h += `<line x1="${PAD}" y1="${p}" x2="${end}" y2="${p}"/><line x1="${p}" y1="${PAD}" x2="${p}" y2="${end}"/>`;
  }
  h += `</g><rect class="grid-edge" x="${PAD}" y="${PAD}" width="${end - PAD}" height="${end - PAD}"/>`;
  const stars = n === 19 ? [3, 9, 15] : [3, 7, 11];
  for (const r of stars) for (const c of stars) h += `<circle class="star" cx="${PAD + c * GAP}" cy="${PAD + r * GAP}" r="4.2"/>`;
  for (let k = 0; k < n; k++) {
    h += `<text class="lbl" x="${PAD + k * GAP}" y="${PAD / 2 - 2}" text-anchor="middle" dominant-baseline="central">${R.LETTERS[k]}</text>`;
    h += `<text class="lbl" x="${PAD / 2 - 3}" y="${PAD + k * GAP}" text-anchor="middle" dominant-baseline="central">${n - k}</text>`;
  }
  h += `<g id="lyStones"></g><g id="lyMarks"></g><g id="lyHover"></g>`;
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.innerHTML = h;
}
function renderStones() {
  const S = A.S;
  let h = '';
  for (let i = 0; i < S.board.length; i++) {
    const v = S.board[i];
    if (!v) continue;
    h += `<g transform="translate(${px(i)} ${py(i)})"><g class="stone${justPlaced.has(i) ? ' drop' : ''}"><circle class="st-shadow" cx="1.6" cy="2.6" r="${RAD}"/><circle r="${RAD}" fill="url(#${v === B ? 'gB' : 'gW'})"${v === W ? ' stroke="#9d978a" stroke-width=".8"' : ''}/></g></g>`;
  }
  $('lyStones').innerHTML = h;
  justPlaced.clear();
}
function renderMarks() {
  const S = A.S;
  let h = '';
  if (S.phase === 'select' || S.phase === 'bid' || S.phase === 'result') {
    for (const i of S.lastPlaced) if (S.board[i]) h += `<circle class="mk-last" cx="${px(i)}" cy="${py(i)}" r="4"/>`;
  }
  if ((S.phase === 'select' || S.phase === 'bid' || S.phase === 'reveal') && S.sel.length) {
    if (S.sel.length >= 2 && S.phase !== 'reveal') {
      const s = S.sel.slice().sort((a, b) => a - b), a = s[0], b = s[s.length - 1];
      h += `<line class="mk-band" x1="${px(a)}" y1="${py(a)}" x2="${px(b)}" y2="${py(b)}"/>`;
    }
    S.sel.forEach((i, k) => {
      const x = px(i), y = py(i), placed = S.phase === 'reveal' && k < S.revealed;
      if (!placed) h += `<circle class="mk-ring" cx="${x}" cy="${y}" r="16"/>`;
      h += `<g class="mk-badge"><circle cx="${x + 15}" cy="${y - 15}" r="8.5"/><text x="${x + 15}" y="${y - 14.5}" text-anchor="middle" dominant-baseline="central">${k + 1}</text></g>`;
    });
  }
  if (canSelectNow() && S.sel.length > 0 && S.sel.length < 3) {
    for (const i of R.candidates(S, S.sel)) h += `<circle class="mk-hint" cx="${px(i)}" cy="${py(i)}" r="5"/>`;
  }
  if (S.phase === 'over' && S.winLine && S.winLine.length) {
    const a = S.winLine[0], b = S.winLine[S.winLine.length - 1];
    h += `<line class="mk-win" x1="${px(a)}" y1="${py(a)}" x2="${px(b)}" y2="${py(b)}"/>`;
    for (const i of S.winLine) h += `<circle class="mk-winring" cx="${px(i)}" cy="${py(i)}" r="20.5"/>`;
  }
  $('lyMarks').innerHTML = h;
}
function renderHover() {
  const S = A.S;
  let h = '', ptr = false;
  if (hoverCell >= 0 && canSelectNow() && !S.board[hoverCell]) {
    if (S.sel.includes(hoverCell)) ptr = true;
    else if (startSet.has(hoverCell)) { ptr = true; h = `<circle class="mk-hover" cx="${px(hoverCell)}" cy="${py(hoverCell)}" r="16"/>`; }
  }
  $('lyHover').innerHTML = h;
  svg.style.cursor = ptr ? 'pointer' : 'default';
}
function cellFromEvent(e) {
  const m = svg.getScreenCTM();
  if (!m || !A.S) return -1;
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
  const n = A.S.n, c = Math.round((p.x - PAD) / GAP), r = Math.round((p.y - PAD) / GAP);
  if (r < 0 || c < 0 || r >= n || c >= n) return -1;
  if (Math.hypot(p.x - (PAD + c * GAP), p.y - (PAD + r * GAP)) > GAP * 0.56) return -1;
  return r * n + c;
}

/* ---------- 옆 패널 ---------- */
function connInfo() {
  switch (A.conn) {
    case 'open': return { label: '연결됨', cls: 'open' };
    case 'waiting': return { label: A.ready ? '상대 기다리는 중' : '방 여는 중', cls: '' };
    case 'connecting': return { label: '연결 중', cls: '' };
    case 'lost': return { label: A.role === 'host' ? '상대 연결 끊김' : '재연결 중', cls: 'bad' };
    case 'noroom': return { label: '방 없음', cls: 'bad' };
    case 'full': return { label: '방이 가득 참', cls: 'bad' };
    case 'error': return { label: '연결 오류', cls: 'bad' };
    case 'stuck': return { label: '연결 실패', cls: 'bad' };
    default: return { label: '', cls: '' };
  }
}
// 지금 상대와 어떤 길로 이어져 있는지
function viaLabel() {
  const v = A.link && A.link.via ? A.link.via() : '';
  return v === 'relay' ? '중계 서버 경유' : v === 'p2p' ? '직접 연결' : '';
}
function relayReasonText() {
  switch (A.relayReason) {
    case 'forced': return '중계 연결 모드로 접속했습니다.';
    case 'signal': return '직접 연결용 서버에 닿지 않아 중계 서버로 연결합니다.';
    case 'nolib': return '직접 연결 기능을 불러오지 못해 중계 서버로 연결합니다.';
    default: return '직접 연결(P2P)이 열리지 않아 중계 서버로 연결합니다. 모바일 데이터나 공유기 설정 때문에 흔히 생기는 일입니다.';
  }
}
function renderMeta() {
  const S = A.S, r = S.rules, chips = [];
  if (A.mode === 'online') {
    const c = connInfo();
    chips.push(['온라인 1:1'], [`방 ${A.code}`]);
    if (!A.placeholder) chips.push([`나는 ${cn(A.me)}`]);
    if (c.label) chips.push([c.label, c.cls === 'open' ? 'conn-open' : c.cls === 'bad' ? 'conn-bad' : '']);
    if (A.conn === 'open' && viaLabel()) chips.push([viaLabel()]);
  } else {
    chips.push([A.mode === 'ai' ? `컴퓨터 대전 · 나는 ${cn(A.human)}` : '한 화면 2인']);
  }
  const secs = s => (s ? `${s}초` : '무제한');
  if (!A.placeholder) chips.push([`${S.n} × ${S.n}`], [`라운드마다 ${r.grant}코인`], ['남긴 코인 절반 이월'], [`최대 ${r.cap}코인`], [`선택 ${secs(r.selectSec)} · 입찰 ${secs(r.bidSec)}`], [r.exact ? '정확히 5목' : '5목 이상 승리']);
  setHTML($('meta'), chips.map(([t, c]) => `<span${c ? ` class="${c}"` : ''}>${t}</span>`).join(''));
  setHTML($('howtoCoin'), `<b>코인</b> 라운드마다 ${r.grant}코인씩 받습니다. 걸지 않고 남긴 코인은 절반(소수점 버림)만 다음 라운드로 넘어가고, 한 라운드 보유량은 최대 ${r.cap}코인입니다.`);
}
function renderPlayers() {
  const S = A.S;
  const card = p => {
    const selr = S.selector === p && S.phase !== 'over';
    const rr = S.roundResult, settled = (S.phase === 'result' || S.phase === 'over') && rr;
    const g = S.rules.grant, c = S.carry[p] || 0;
    let source = c ? `지급 ${g} + 이월 ${c}${g + c > S.rules.cap ? ` → 최대 ${S.rules.cap}` : ''}` : `지급 ${g}`;
    if (settled && S.phase === 'result') source = `다음 라운드 ${rr.next[p]}코인`;
    let status = '';
    if (S.phase === 'bid') {
      const sealed = A.mode === 'online' ? S.commits[p] : S.bids[p];
      status = sealed ? '<span class="ok">입찰 봉인됨</span>' : '<span>입찰 중</span>';
    } else if (settled) status = `<span class="neg">사용 ${rr.spent[p]}</span><span>이월 ${rr.carry[p]}</span>`;
    const stones = S.board.filter(v => v === p).length;
    return `<div class="pcard${selr ? ' is-sel' : ''}${S.phase === 'over' && S.winner === p ? ' is-win' : ''}">
      <div class="pc-top">${st(p, 'lg')}<div class="pc-name"><strong>${cn(p)}</strong><span>${whoLabel(p)}</span></div>${selr ? '<span class="tag" title="동점인 칸은 선택자가 가져갑니다">선택자</span>' : ''}</div>
      <div class="pc-coins"><span class="coin" aria-hidden="true"></span><b>${S.coins[p]}</b><small>${settled ? '남음' : '코인'}</small></div>
      <div class="pc-meta"><span>${source}</span></div>
      <div class="pc-meta"><span>돌 ${stones}개</span>${status}</div>
    </div>`;
  };
  setHTML($('players'), A.placeholder ? '' : card(B) + card(W));
}
const selChips = () => `<div class="sel-chips">` + [0, 1, 2].map(k => {
  const i = A.S.sel[k];
  return `<span class="sel-chip${i === undefined ? ' empty' : ''}"><span class="badge">${k + 1}</span>${i === undefined ? '—' : cname(i)}</span>`;
}).join('') + `</div>`;
function shareRow() {
  return `<div class="share"><input class="share-url" readonly value="${esc(shareLink())}" aria-label="초대 링크"><button type="button" class="btn ghost" data-act="copy">링크 복사</button>${navigator.share ? '<button type="button" class="btn ghost" data-act="share">공유</button>' : ''}</div>`;
}
function tieNote(b) {
  const s = A.S.selector;
  return b === s
    ? `이번 라운드 선택자는 ${cn(b)}${meTag(b)}입니다. 금액이 같은 칸은 ${cn(b)}이 가져갑니다.`
    : `이번 라운드 선택자는 ${cn(s)}${meTag(s)}입니다. 금액이 같으면 ${cn(s)}이 가져가니 이기려면 더 많이 걸어야 합니다.`;
}
function bannersHtml() {
  if (A.mode !== 'online' || A.placeholder || (A.role === 'host' && !A.guestSeen)) return '';
  let h = '';
  if (A.conn === 'lost') h += `<div class="banner">${A.role === 'host' ? '상대 연결이 끊겼습니다. 상대가 같은 링크로 다시 들어오면 이어서 진행합니다.' : '방장과 연결이 끊겼습니다. 다시 연결하는 중입니다.'}</div>`;
  if (A.conn === 'error') h += `<div class="banner">연결 서버와 통신이 원활하지 않습니다. 계속 안 되면 새로고침하세요.</div>`;
  if (A.verify) h += `<div class="banner">${A.verify}</div>`;
  if (A.verMismatch) h += `<div class="banner">상대와 게임 버전이 다릅니다. 사이트가 막 업데이트됐을 수 있으니 두 사람 모두 새로고침하세요.</div>`;
  return h;
}
function specialHtml() {
  if (A.mode !== 'online') return '';
  const menu = `<button type="button" class="btn ghost" data-act="lobby">메뉴</button>`;
  if (A.role === 'host' && !A.guestSeen) {
    const head = `<p class="eyebrow">온라인 1:1 · 방 만들기</p>`;
    if (A.conn === 'error') {
      return head + `<h2>방을 열지 못했습니다</h2><p class="muted">${peerAvailable() ? '연결 서버에 접속하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도하세요.' : '온라인 연결 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침하세요.'}</p><div class="actions"><button type="button" class="btn pick" data-act="rehost">다시 시도</button>${menu}</div>`;
    }
    return head + `<h2>${A.ready ? '상대를 기다리는 중' : '<span class="wait-dots">방을 여는 중</span>'}</h2>
      <div class="room-code" aria-label="방 코드">${A.code}</div>
      ${shareRow()}
      <p class="muted">이 링크나 방 코드를 상대에게 보내세요. 상대가 들어오면 바로 1라운드가 시작됩니다. 나는 ${cn(A.me)}입니다.</p>
      <p class="note">${A.ready ? '방이 열렸습니다. 이 창을 닫으면 방이 사라지니 게임이 끝날 때까지 열어 두세요.' : '연결 서버에 방을 등록하고 있습니다.'}</p>`;
  }
  if (A.role === 'guest' && A.placeholder) {
    const head = `<p class="eyebrow">온라인 1:1 · 방 ${A.code} 참가</p>`;
    if (A.conn === 'noroom') return head + `<h2>방을 찾을 수 없습니다</h2><p class="muted">방 코드가 맞는지, 방장이 방 화면을 열어 두었는지 확인하세요.</p><div class="actions"><button type="button" class="btn pick" data-act="retry">다시 시도</button>${menu}</div>`;
    if (A.conn === 'full') return head + `<h2>이미 두 명이 들어와 있는 방입니다</h2><p class="muted">새 방을 만들거나 다른 코드로 참가하세요.</p><div class="actions">${menu}</div>`;
    if (A.conn === 'error') return head + `<h2>연결하지 못했습니다</h2><p class="muted">${peerAvailable() ? '연결 서버에 접속하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도하세요.' : '온라인 연결 라이브러리를 불러오지 못했습니다. 새로고침해 보세요.'}</p><div class="actions"><button type="button" class="btn pick" data-act="retry">다시 시도</button>${menu}</div>`;
    if (A.conn === 'stuck') return head + `<h2>연결하지 못했습니다</h2><p class="muted">직접 연결도, 중계 서버 연결도 되지 않았습니다. 방 코드가 맞는지, 방장이 방 화면을 열어 두었는지 확인하고 다시 시도하세요.</p><div class="actions"><button type="button" class="btn pick" data-act="retry">다시 시도</button>${menu}</div>`;
    if (A.relaying) return head + `<h2><span class="wait-dots">중계 서버로 연결하는 중</span></h2><p class="muted">${relayReasonText()}</p><div class="actions">${menu}</div>`;
    return head + `<h2><span class="wait-dots">연결하는 중</span></h2><p class="muted">${A.slow ? '연결이 오래 걸리고 있습니다. 방장이 방 화면을 열어 두었는지 확인하세요.' : '방장 브라우저와 직접 연결하고 있습니다. 몇 초 안에 안 되면 중계 서버로 자동 전환합니다.'}</p><div class="actions">${menu}</div>`;
  }
  return '';
}
function selectHtml(eb) {
  const S = A.S, s = S.selector;
  if (canSelectNow()) {
    const title = A.mode === 'online' ? '내 차례: 이어진 3칸을 고르세요' : `${cn(s)}이 이어진 3칸을 고릅니다`;
    return eb('칸 선택') + `<h2>${st(s, 'lg')}${title}</h2>
      ${timerHtml('남은 시간')}
      <p class="muted">가로·세로·대각선으로 이어진 빈 칸 3개를 누르세요. 양 끝 두 칸만 눌러도 가운데가 채워집니다.</p>
      ${selChips()}
      <div class="actions"><button type="button" class="btn ghost" data-act="clear"${S.sel.length ? '' : ' disabled'}>다시 고르기</button><button type="button" class="btn pick" data-act="start"${S.sel.length === 3 ? '' : ' disabled'}>이 3칸으로 경매 시작</button></div>
      <p class="note">${cn(s)}${meTag(s)}이 이번 라운드 선택자입니다. 입찰액이 같은 칸은 ${cn(s)}이 가져갑니다.</p>`;
  }
  if (isAI(s)) return eb('칸 선택') + `<h2>${st(s, 'lg')}컴퓨터가 3칸을 고르는 중</h2><p class="muted">고른 칸이 판에 표시되면 곧바로 입찰로 넘어갑니다.</p>` + selChips();
  return eb('칸 선택') + `<h2>${st(s, 'lg')}상대(${cn(s)})가 3칸을 고르는 중</h2>${timerHtml('상대 남은 시간')}<p class="muted">상대가 고르는 칸이 판에 실시간으로 보입니다. 이번 라운드는 상대가 선택자라 금액이 같은 칸은 상대가 가져갑니다.</p>` + selChips();
}
function bidFormHtml(b) {
  const S = A.S, have = S.coins[b];
  const tag = A.mode === 'local' ? `봉인 입찰 ${A.local.bidIndex}/2` : '봉인 입찰';
  let h = `<p class="eyebrow">${S.round}라운드 · ${tag}</p><h2>${st(b, 'lg')}${A.mode === 'online' ? '내 입찰' : cn(b) + '의 입찰'}</h2>${timerHtml('남은 시간')}<p class="muted">칸마다 걸 코인을 정하세요. 0도 걸 수 있습니다. 시간이 끝나면 입력해 둔 금액으로 자동 봉인됩니다.</p><div class="bid-rows">`;
  S.sel.forEach((cell, k) => {
    h += `<div class="bid-row"><span class="badge">${k + 1}</span><span class="coord">${cname(cell)}</span><div class="stepper">
      <button type="button" data-act="dec" data-k="${k}" aria-label="${k + 1}번 칸 입찰 1 줄이기">−</button>
      <input class="bid-input" id="bid${k}" type="number" inputmode="numeric" min="0" max="${have}" step="1" value="${A.draft[k] || 0}" aria-label="${k + 1}번 칸 ${cname(cell)} 입찰 코인">
      <button type="button" data-act="inc" data-k="${k}" aria-label="${k + 1}번 칸 입찰 1 늘리기">+</button></div></div>`;
  });
  h += `</div><div class="bid-sum" id="bidSum"></div><p class="note">${tieNote(b)}</p><p class="muted small" id="oppStatus" hidden></p>
    <div class="actions"><button type="button" class="btn pick" data-act="seal" id="btnSeal">입찰 봉인</button></div>`;
  return h;
}
function updateOppStatus() {
  const el = $('oppStatus');
  if (!el) return;
  let t = '';
  if (A.mode === 'ai') t = '컴퓨터는 판만 보고 이미 입찰을 봉인했습니다.';
  else if (A.mode === 'online') t = A.S.commits[other(A.me)] ? '상대는 이미 입찰을 봉인했습니다.' : '상대도 지금 입찰하는 중입니다.';
  el.textContent = t; el.hidden = !t;
}
function bidWaitHtml(eb) {
  const S = A.S;
  if (A.mode === 'local' && A.local.curtain) {
    const b = A.local.bidder;
    return eb(`봉인 입찰 ${A.local.bidIndex}/2`) + `<div class="curtain">${st(b, 'xl')}<h2>${cn(b)} 입찰 차례</h2><p class="muted">${cn(other(b))} 플레이어는 잠시 화면을 보지 마세요.<br>봉인한 금액은 공개 전까지 가려집니다.</p><button type="button" class="btn pick" data-act="open">${cn(b)} 입찰 입력하기</button></div>`;
  }
  const me = A.me, opp = other(me);
  const sec = A.secret && A.secret.gid === S.gid && A.secret.round === S.round ? A.secret : null;
  const mine = sec ? `<div class="my-bid">내 입찰 ${S.sel.map((c, k) => `<span><span class="badge">${k + 1}</span>${sec.bids[k]}</span>`).join('')}</div>` : '';
  const msg = S.commits[me] && S.commits[opp] ? '둘 다 봉인했습니다. 공개하는 중' : S.commits[me] ? '상대가 입찰하는 중' : '봉인값을 보내는 중';
  return eb('봉인 입찰') + `<h2>${st(me, 'lg')}입찰을 봉인했습니다</h2>${mine}${S.commits[opp] ? '' : timerHtml('입찰 마감까지')}<p class="muted"><span class="wait-dots">${msg}</span></p><p class="note">상대에게는 입찰액 대신 암호화된 봉인값만 전달됩니다. 두 사람이 모두 봉인하면 동시에 공개됩니다.</p>`;
}
function revealTable() {
  const S = A.S, res = S.roundResult.res, revealing = S.phase === 'reveal';
  let h = `<div class="reveal"><span></span>`;
  res.forEach((r, k) => { h += `<div class="rv-h"><span class="badge">${k + 1}</span>${cname(r.cell)}</div>`; });
  for (const p of [B, W]) {
    h += `<div class="rv-l">${st(p)}${cn(p)}${meTag(p)}</div>`;
    res.forEach((r, k) => {
      const shown = !revealing || k < S.revealed, cls = ['rv-n'];
      if (!shown) cls.push('sealed');
      else { if (r.win === p) cls.push('won'); if (revealing && k === S.revealed - 1) cls.push('flip'); }
      h += `<div class="${cls.join(' ')}">${shown ? S.bids[p][k] : '?'}</div>`;
    });
  }
  h += `<div class="rv-l">낙찰</div>`;
  res.forEach((r, k) => {
    const shown = !revealing || k < S.revealed;
    h += `<div class="rv-r">${shown ? `${st(r.win)}${cn(r.win)}${r.tie ? '<em>동점 · 선택자</em>' : ''}` : ''}</div>`;
  });
  return h + `</div>`;
}
function summaryHtml() {
  const rr = A.S.roundResult, cnt = { 1: 0, 2: 0 };
  rr.res.forEach(r => { cnt[r.win]++; });
  const to = A.S.timeouts || {};
  const line = p => `<span>${st(p)}${cn(p)}${meTag(p)} <b>${cnt[p]}칸</b> · 사용 <b>${rr.spent[p]}</b> · 남음 ${rr.left[p]} → 이월 <b>${rr.carry[p]}</b>${to[p] ? ' <span class="lg-to">시간 초과</span>' : ''}</span>`;
  return `<div class="summary">${line(B)}${line(W)}</div>`;
}
function resultHtml(eb) {
  const S = A.S, p = S.phase;
  let h = '';
  if (p === 'over') {
    if (S.winner) {
      const sub = A.mode === 'ai' ? (S.winner === A.human ? ' · 내가 이겼습니다' : ' · 컴퓨터가 이겼습니다')
        : A.mode === 'online' ? (S.winner === A.me ? ' · 내가 이겼습니다' : ' · 상대가 이겼습니다') : '';
      h += `<div class="verdict">${st(S.winner, 'xl')}<div><p class="eyebrow">${S.round}라운드 · 게임 종료${sub}</p><h2>${cn(S.winner)} 승리</h2><p class="muted">${S.endReason}</p></div></div>`;
    } else {
      h += `<div class="verdict"><div><p class="eyebrow">${S.round}라운드 · 게임 종료</p><h2>무승부</h2><p class="muted">${S.endReason}</p></div></div>`;
    }
  } else {
    h += eb(p === 'reveal' ? '입찰 공개' : '라운드 결과') + `<h2>${p === 'reveal' ? '봉인을 엽니다' : '경매 결과'}</h2>`;
  }
  if (S.roundResult) h += revealTable() + (p !== 'reveal' ? summaryHtml() : '');
  if (p === 'result') {
    const n = other(S.selector);
    h += `<div class="actions"><button type="button" class="btn pick" data-act="next">다음 라운드 · ${cn(n)}${meTag(n)}이 3칸 선택</button></div>`;
  }
  if (p === 'over') {
    h += `<div class="actions"><button type="button" class="btn pick" data-act="rematch">다시 하기</button><button type="button" class="btn ghost" data-act="lobby">메뉴</button></div>`;
    if (A.mode === 'online') h += `<p class="note">다시 하면 같은 방에서 흑백을 바꿔 새 판을 시작합니다.</p>`;
  }
  return h;
}
function renderPhase() {
  const S = A.S, body = $('phaseBody');
  setHTML($('banners'), bannersHtml());
  const special = specialHtml();
  if (special) { body.dataset.key = ''; setHTML(body, special); return; }
  const b = myBidder();
  if (S.phase === 'bid' && b && !(A.mode === 'local' && A.local.curtain)) {
    // 입력 중인 칸이 다시 그려져 초점을 잃지 않도록, 같은 입찰 화면이면 그대로 둔다
    const key = `form:${S.gid}:${S.round}:${b}`;
    if (A.draftKey !== key) { A.draftKey = key; A.draft = [0, 0, 0]; }
    if (body.dataset.key !== key) { body.innerHTML = bidFormHtml(b); body._h = null; body.dataset.key = key; }
    updateBidSummary(); updateOppStatus();
    return;
  }
  body.dataset.key = '';
  const eb = t => `<p class="eyebrow">${S.round}라운드 · ${t}</p>`;
  setHTML(body, S.phase === 'select' ? selectHtml(eb) : S.phase === 'bid' ? bidWaitHtml(eb) : resultHtml(eb));
}
function renderRoom() {
  const box = $('roomBox');
  const show = A.mode === 'online' && !A.placeholder && !(A.role === 'host' && !A.guestSeen);
  box.hidden = !show;
  if (!show) return;
  const c = connInfo();
  const via = A.conn === 'open' ? viaLabel() : '';
  const viaNote = via === '중계 서버 경유'
    ? '직접 연결(P2P)이 안 되는 네트워크라 공개 중계 서버를 거쳐 주고받고 있습니다. 입찰액은 봉인된 채로 지나가므로 미리 보이지 않습니다.'
    : via === '직접 연결' ? '두 브라우저가 서버를 거치지 않고 직접 이어져 있습니다.' : '';
  setHTML(box, `<h3>온라인 방</h3><div class="room-line"><span class="room-mini">${A.code}</span><span class="conn-chip ${c.cls}">${c.label}</span>${via ? `<span class="conn-chip">${via}</span>` : ''}<span class="muted small">나는 ${cn(A.me)}</span></div>${viaNote ? `<p class="muted small">${viaNote}</p>` : ''}${shareRow()}<p class="muted small">연결이 끊기면 ${A.role === 'host' ? '상대가 이 링크로 다시 들어오면' : '이 링크를 다시 열면'} 이어서 진행합니다.</p>`);
}
function renderLog() {
  const S = A.S;
  if (!S.log.length || A.placeholder) {
    setHTML($('log'), `<li class="empty">아직 끝난 경매가 없습니다. 라운드마다 고른 칸, 양쪽 입찰액, 낙찰 결과가 여기에 쌓입니다.</li>`);
    return;
  }
  setHTML($('log'), S.log.slice().reverse().map(L => `<li>
    <div class="lg-head"><span class="lg-r">R${L.round}</span>${st(L.selector)}<span>${cn(L.selector)} 선택</span>${L.timeouts && L.timeouts.sel ? '<span class="lg-to">자동 선택</span>' : ''}${L.timeouts && (L.timeouts[B] || L.timeouts[W]) ? `<span class="lg-to">${[B, W].filter(p => L.timeouts[p]).map(cn).join('·')} 입찰 시간 초과</span>` : ''}<span class="lg-cells">${L.cells.map(cname).join(' · ')}</span></div>
    <div class="lg-bids"><span>${st(B)}${L.bids[B].join(' / ')}</span><span>${st(W)}${L.bids[W].join(' / ')}</span><span class="lg-res">→ ${L.wins.map((w, k) => st(w) + (L.ties[k] ? '<sup title="동점, 선택자 우선">=</sup>' : '')).join('')}</span>${L.carry ? `<span>이월 흑 ${L.carry[B]} · 백 ${L.carry[W]}</span>` : ''}</div>
  </li>`).join(''));
}
function renderCaption() {
  const S = A.S, s = S.selector;
  let t = '';
  if (A.mode === 'online' && A.placeholder) t = `방 ${A.code}에 연결 중`;
  else if (A.mode === 'online' && A.role === 'host' && !A.guestSeen) t = '상대가 들어오면 1라운드가 시작됩니다';
  else {
    switch (S.phase) {
      case 'select':
        if (canSelectNow()) t = `${S.round}라운드 · ${A.mode === 'online' ? '내 차례' : cn(s) + ' 차례'}: 이어진 빈 칸 3개를 고르세요`;
        else if (isAI(s)) t = `${S.round}라운드 · 컴퓨터(${cn(s)})가 3칸을 고르고 있습니다`;
        else t = `${S.round}라운드 · 상대(${cn(s)})가 3칸을 고르고 있습니다`;
        break;
      case 'bid': t = `${S.round}라운드 · 선택한 3칸에 봉인 입찰 중`; break;
      case 'reveal': t = `${S.round}라운드 · 입찰 공개 중`; break;
      case 'result': t = `${S.round}라운드 결과 · 빨간 점이 이번에 놓인 돌`; break;
      case 'over': t = S.winner ? `${cn(S.winner)} 승리 · ${S.endReason}` : '무승부'; break;
    }
  }
  $('capText').textContent = t;
}
function render() {
  const S = A.S;
  if (!S) return;
  if (builtSize !== S.n) { buildBoardSvg(S.n); builtSize = S.n; }
  startSet = canSelectNow() ? R.candidates(S, []) : new Set();
  renderStones(); renderMarks(); renderHover();
  renderMeta(); renderPlayers(); renderPhase(); renderRoom(); renderLog(); renderCaption();
  updateTimers();
  maybeAI();
}

/* ---------- 메뉴(새 게임 / 방 만들기 / 참가) ---------- */
// 혼자 하는 모드에서는 메뉴·규칙 창을 보는 동안 시간을 멈춘다 (온라인은 상대가 기다리므로 멈추지 않음)
function openOverlay(id) {
  const o = $(id);
  o.hidden = false;
  if (A.mode !== 'online') pause('overlay');
  const f = o.querySelector('input:checked, button, input');
  if (f && !COARSE) f.focus();
}
function closeOverlays() {
  document.querySelectorAll('.overlay').forEach(o => { o.hidden = true; });
  resume('overlay');
  if (A.S) render();
}
function openLobby() {
  const p = loadPrefs(), E = $('setForm').elements;
  E.namedItem('mode').value = p.mode;
  E.namedItem('human').value = String(p.human);
  E.namedItem('grant').value = p.rules.grant;
  E.namedItem('cap').value = p.rules.cap;
  E.namedItem('size').value = String(p.rules.size);
  E.namedItem('exact').value = p.rules.exact ? '1' : '0';
  E.namedItem('selectSec').value = p.rules.selectSec;
  E.namedItem('bidSec').value = p.rules.bidSec;
  $('joinCode').value = '';
  syncLobby();
  openOverlay('lobby');
}
function syncLobby() {
  const E = $('setForm').elements, mode = E.namedItem('mode').value;
  $('colorField').hidden = mode === 'local';
  $('colorLegend').textContent = mode === 'online' ? '내 돌 (상대는 반대 색)' : '내 돌';
  $('lobbySubmit').textContent = mode === 'online' ? '방 만들기' : '게임 시작';
  $('modeHint').textContent = mode === 'online'
    ? '방을 만들면 초대 링크가 나옵니다. 상대는 링크를 열거나 아래 칸에 방 코드를 넣어 참가합니다. 각자 자기 화면에서 몰래 입찰합니다.'
    : mode === 'local' ? '한 기기에서 번갈아 입찰합니다. 상대가 입찰할 때는 화면을 보지 마세요.'
    : '컴퓨터는 판만 보고 입찰합니다.';
  const g = R.clampInt(E.namedItem('grant').value, 1, 999, 10);
  const c = Math.max(g, R.clampInt(E.namedItem('cap').value, 1, 999, 15));
  const sz = E.namedItem('size').value || '15';
  const rr = R.sanitizeRules({ selectSec: E.namedItem('selectSec').value, bidSec: E.namedItem('bidSec').value });
  const secs = s => (s ? `${s}초` : '무제한');
  $('ruleSummary').textContent = `규칙 설정 · 라운드마다 ${g}코인 · 최대 ${c} · 선택 ${secs(rr.selectSec)} · 입찰 ${secs(rr.bidSec)} · ${sz}×${sz}`;
  $('leaveNote').hidden = A.mode !== 'online';
}

/* ---------- 이벤트 ---------- */
async function copyLink(el) {
  const url = shareLink();
  try { await navigator.clipboard.writeText(url); flash('초대 링크를 복사했습니다.', true); }
  catch (e) {
    const inp = el.closest('.share') && el.closest('.share').querySelector('input');
    if (inp) { inp.focus(); inp.select(); }
    flash('링크를 선택했습니다. 복사해서 상대에게 보내세요.', true);
  }
}
function handleAct(a, el) {
  const S = A.S;
  switch (a) {
    case 'clear': if (canSelectNow()) act({ type: 'sel', cells: [] }, S.selector); break;
    case 'start': if (canSelectNow()) act({ type: 'start' }, S.selector); break;
    case 'open': A.local.curtain = false; arm('bid'); render(); focusBid(); break;
    case 'inc': case 'dec': stepBid(Number(el.dataset.k), a === 'inc' ? 1 : -1); break;
    case 'seal': seal(); break;
    case 'next': act({ type: 'next' }, S.selector); break;
    case 'rematch': act({ type: 'rematch' }, A.me); break;
    case 'lobby': openLobby(); break;
    case 'retry': startGuest(A.code, A.forceRelay); break;
    case 'rehost': startHost(A.me, S.rules); break;
    case 'copy': copyLink(el); break;
    case 'share':
      if (navigator.share) navigator.share({ title: '입찰 오목', text: `입찰 오목 한 판 해요. 방 코드 ${A.code}`, url: shareLink() }).catch(() => {});
      break;
  }
}
svg.addEventListener('pointermove', e => {
  if (e.pointerType === 'touch') return;
  const i = cellFromEvent(e);
  if (i !== hoverCell) { hoverCell = i; if (A.S) renderHover(); }
});
svg.addEventListener('pointerleave', () => { hoverCell = -1; if (A.S) renderHover(); });
svg.addEventListener('click', e => { const i = cellFromEvent(e); if (i >= 0) onCellClick(i); });

document.addEventListener('click', e => {
  const t = e.target.closest('[data-act]');
  if (t && !t.disabled) { handleAct(t.dataset.act, t); return; }
  if (e.target.closest('[data-close]')) { closeOverlays(); return; }
  if (e.target.classList && e.target.classList.contains('overlay')) closeOverlays();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeOverlays(); });
const phaseEl = $('phase');
phaseEl.addEventListener('input', e => { if (e.target.classList.contains('bid-input')) updateBidSummary(); });
phaseEl.addEventListener('change', e => {
  if (e.target.classList.contains('bid-input')) { e.target.value = R.clampInt(e.target.value, 0, 999999, 0); updateBidSummary(); }
});
phaseEl.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.classList.contains('bid-input')) { e.preventDefault(); seal(); } });

$('btnRules').addEventListener('click', () => openOverlay('rulesOverlay'));
$('btnNew').addEventListener('click', openLobby);
$('setForm').addEventListener('change', syncLobby);
$('setForm').addEventListener('input', syncLobby);
$('setForm').addEventListener('submit', e => {
  e.preventDefault();
  const E = e.target.elements, mode = E.namedItem('mode').value;
  const human = Number(E.namedItem('human').value) === W ? W : B;
  const rules = R.sanitizeRules({
    grant: E.namedItem('grant').value, cap: E.namedItem('cap').value, size: E.namedItem('size').value, exact: E.namedItem('exact').value === '1',
    selectSec: E.namedItem('selectSec').value, bidSec: E.namedItem('bidSec').value,
  });
  store.set(PREFS_KEY, { mode, human, rules });
  closeOverlays();
  if (mode === 'online') startHost(human, rules);
  else startOffline(mode === 'ai' ? 'ai' : 'local', human, rules);
});
$('joinForm').addEventListener('submit', e => {
  e.preventDefault();
  const code = normalizeCode($('joinCode').value);
  if (code.length < 4) { flash('방 코드를 확인하세요.'); return; }
  closeOverlays();
  startGuest(code);
});

/* ---------- 시작 ---------- */
function boot() {
  cleanupHosts();
  setInterval(tick, 250);
  // 창을 닫거나 새로고침할 때 상대에게 바로 알린다
  // 연결도 바로 닫아 두면 상대가 더 빨리 알아채고, 방장 새로고침 때는 방 ID를 금방 다시 쓸 수 있다
  window.addEventListener('pagehide', () => {
    if (!A.link) return;
    A.link.send({ t: 'bye' });
    A.link.destroy();
  });
  const q = new URLSearchParams(location.search);
  const room = normalizeCode(q.get('room')), host = normalizeCode(q.get('host'));
  if (room) { startGuest(room, q.get('relay') === '1'); return; } // relay=1: 처음부터 중계 연결
  if (host) {
    const saved = store.get(HOST_KEY + host);
    if (saved && saved.S && Array.isArray(saved.S.board)) { startHost(saved.me === W ? W : B, saved.S.rules, saved); return; }
  }
  const p = loadPrefs();
  startOffline(p.mode === 'ai' ? 'ai' : 'local', p.human, p.rules);
  openLobby();
}
boot();
