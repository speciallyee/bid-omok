// 입찰 오목 규칙 엔진. 화면(DOM)과 무관하게 게임 상태만 다룹니다.
export const B = 1, W = 2;
export const other = p => 3 - p;
export const LETTERS = 'ABCDEFGHIJKLMNOPQRS';
export const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];
export const RULE_DEFAULTS = { grant: 10, cap: 15, size: 15, exact: false, selectSec: 60, bidSec: 60 };

export const sum = a => a.reduce((x, y) => x + y, 0);
export const colorName = p => (p === B ? '흑' : '백');
export const cellName = (n, i) => LETTERS[i % n] + (n - Math.floor(i / n));

export function clampInt(v, lo, hi, d) {
  v = Math.floor(Number(v));
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
}
export function sanitizeRules(r) {
  r = r || {};
  const grant = clampInt(r.grant, 1, 999, RULE_DEFAULTS.grant);
  const cap = Math.max(grant, clampInt(r.cap, 1, 999, RULE_DEFAULTS.cap));
  // 제한 시간(초): 0이면 무제한, 그 밖에는 10~600초
  const secs = (v, d) => { const t = clampInt(v, 0, 600, d); return t === 0 ? 0 : Math.max(10, t); };
  return {
    grant, cap, size: Number(r.size) === 19 ? 19 : 15, exact: !!r.exact,
    selectSec: secs(r.selectSec, RULE_DEFAULTS.selectSec), bidSec: secs(r.bidSec, RULE_DEFAULTS.bidSec),
  };
}

// 코인: 입찰하지 않고 남긴 코인은 절반(버림)만 이월, 다음 라운드 = min(최대, 지급 + 이월)
export const carryOf = left => Math.floor(Math.max(0, left) / 2);
export const nextCoins = (rules, carry) => Math.min(rules.cap, rules.grant + carry);

export function newGame(rules) {
  rules = sanitizeRules(rules);
  const n = rules.size, start = Math.min(rules.cap, rules.grant);
  return {
    v: 1, gid: randomSalt().slice(0, 10), rules, n,
    board: new Array(n * n).fill(0),
    coins: { 1: start, 2: start }, carry: { 1: 0, 2: 0 },
    round: 1, selector: B, phase: 'select', // select | bid | reveal | result | over
    sel: [],
    bids: { 1: null, 2: null }, commits: { 1: null, 2: null }, salts: { 1: null, 2: null },
    revealed: 0, roundResult: null, lastPlaced: [], log: [],
    winner: 0, winLine: [], endReason: '',
    deadline: null, deadlineSpan: 0,               // 지금 단계의 마감 시각(진행 기기 기준 ms)
    timeouts: { sel: false, 1: false, 2: false },  // 이번 라운드 시간 초과 기록
  };
}

const GEO = new Map();
// 5칸짜리 줄(창) 목록과 칸별 소속 창. 컴퓨터 평가에 씁니다.
export function geo(n) {
  if (GEO.has(n)) return GEO.get(n);
  const wins = [], cellWin = Array.from({ length: n * n }, () => []);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) for (const [dr, dc] of DIRS) {
    const er = r + 4 * dr, ec = c + 4 * dc;
    if (er < 0 || er >= n || ec < 0 || ec >= n) continue;
    const w = [];
    for (let k = 0; k < 5; k++) w.push((r + k * dr) * n + (c + k * dc));
    const id = wins.length;
    wins.push(w);
    w.forEach(i => cellWin[i].push(id));
  }
  const g = { wins, cellWin };
  GEO.set(n, g);
  return g;
}

// 비어 있는 이어진 3칸 전부 (각 배열은 오름차순)
export function triples(S, board) {
  board = board || S.board;
  const n = S.n, out = [];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) for (const [dr, dc] of DIRS) {
    const r2 = r + 2 * dr, c2 = c + 2 * dc;
    if (r2 < 0 || r2 >= n || c2 < 0 || c2 >= n) continue;
    const a = r * n + c, b = (r + dr) * n + (c + dc), d = r2 * n + c2;
    if (!board[a] && !board[b] && !board[d]) out.push([a, b, d]);
  }
  return out;
}
export function candidates(S, sel) {
  const set = new Set();
  if (sel.length >= 3) return set;
  for (const t of triples(S)) {
    if (sel.every(x => t.includes(x))) for (const i of t) if (!sel.includes(i)) set.add(i);
  }
  return set;
}
export function isPartialSelection(S, sel) {
  if (!Array.isArray(sel) || sel.length > 3) return false;
  if (new Set(sel).size !== sel.length) return false;
  if (!sel.every(i => Number.isInteger(i) && i >= 0 && i < S.n * S.n && !S.board[i])) return false;
  return sel.length === 0 || triples(S).some(t => sel.every(x => t.includes(x)));
}
const adjacent = (n, a, b) =>
  Math.max(Math.abs(Math.floor(a / n) - Math.floor(b / n)), Math.abs((a % n) - (b % n))) === 1;

// 칸을 눌렀을 때의 새 선택. {sel} 또는 {error}
export function toggleCell(S, sel, i) {
  if (S.board[i]) return { error: '이미 돌이 놓인 칸입니다.' };
  if (sel.includes(i)) return { sel: sel.filter(x => x !== i) };
  const base = sel.length === 3 ? [] : sel;
  if (base.length && candidates(S, base).has(i)) {
    let next = base.concat(i);
    if (next.length === 2 && !adjacent(S.n, next[0], next[1])) {
      const t = triples(S).find(t => t.includes(next[0]) && t.includes(next[1]));
      next = t ? t.slice() : [i];
    }
    if (next.length === 3) next.sort((a, b) => a - b);
    return { sel: next };
  }
  if (candidates(S, []).has(i)) return { sel: [i] };
  return { error: '이 칸을 지나는 빈 3칸 줄이 없습니다.' };
}

// 선택 시간이 끝났을 때: 고르던 칸을 포함하는 3칸 중 하나를 무작위로
export function pickTriple(S, partial) {
  const all = triples(S);
  if (!all.length) return null;
  const pool = all.filter(t => (partial || []).every(x => t.includes(x)));
  const list = pool.length ? pool : all;
  return list[Math.floor(Math.random() * list.length)].slice();
}

export function fiveLine(S, board, i, p) {
  const n = S.n, r = Math.floor(i / n), c = i % n;
  for (const [dr, dc] of DIRS) {
    const line = [i];
    for (const s of [1, -1]) {
      let rr = r + dr * s, cc = c + dc * s;
      while (rr >= 0 && rr < n && cc >= 0 && cc < n && board[rr * n + cc] === p) {
        line.push(rr * n + cc);
        rr += dr * s; cc += dc * s;
      }
    }
    if (S.rules.exact ? line.length === 5 : line.length >= 5) return line.sort((a, b) => a - b);
  }
  return null;
}

/* ---------- 라운드 진행 ---------- */
export function startAuction(S) {
  if (S.phase !== 'select' || S.sel.length !== 3 || !isPartialSelection(S, S.sel)) return false;
  S.sel = S.sel.slice().sort((a, b) => a - b);
  S.phase = 'bid';
  S.bids = { 1: null, 2: null }; S.commits = { 1: null, 2: null }; S.salts = { 1: null, 2: null };
  return true;
}
export function validBids(S, p, bids) {
  return Array.isArray(bids) && bids.length === 3 &&
    bids.every(x => Number.isInteger(x) && x >= 0) && sum(bids) <= S.coins[p];
}
// 같은 기기 안에서의 입찰(한 화면 2인, 컴퓨터 대전)
export function placeBid(S, p, bids) {
  if (S.phase !== 'bid' || S.bids[p] || !validBids(S, p, bids)) return false;
  S.bids[p] = bids.slice();
  return true;
}

// 온라인 봉인 입찰: 해시(입찰액 + 임의값)를 먼저 내고, 둘 다 낸 뒤에 실제 값을 공개합니다.
export function randomSalt() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
export async function hashBid(bids, salt) {
  const data = new TextEncoder().encode(bids.join(',') + '|' + salt);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}
export function commitBid(S, p, hash) {
  if (S.phase !== 'bid' || S.commits[p] || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return false;
  S.commits[p] = hash;
  return true;
}
// true: 공개 성공, false: 지금은 공개할 수 없음, 'bad': 봉인값과 다르거나 규칙 위반
export async function openBid(S, p, bids, salt) {
  if (S.phase !== 'bid' || !S.commits[p] || S.bids[p] || !S.commits[other(p)]) return false;
  if (typeof salt !== 'string' || !validBids(S, p, bids)) return 'bad';
  const h = await hashBid(bids, salt);
  if (S.phase !== 'bid' || S.bids[p] || !S.commits[p]) return false;
  if (h !== S.commits[p]) return 'bad';
  S.bids[p] = bids.slice();
  S.salts[p] = salt;
  return true;
}

export function resolveAuction(S) {
  if (S.phase !== 'bid' || !S.bids[B] || !S.bids[W]) return false;
  const res = S.sel.map((cell, k) => {
    const b = S.bids[B][k], w = S.bids[W][k];
    if (b > w) return { cell, win: B, tie: false };
    if (w > b) return { cell, win: W, tie: false };
    return { cell, win: S.selector, tie: true }; // 동점은 선택자 우선
  });
  const spent = {}, left = {}, carry = {}, next = {};
  for (const p of [B, W]) {
    spent[p] = sum(S.bids[p]); // 낙찰 여부와 관계없이 입찰한 코인은 사용됨
    left[p] = S.coins[p] - spent[p];
    carry[p] = carryOf(left[p]);
    next[p] = nextCoins(S.rules, carry[p]);
    S.coins[p] = left[p];
  }
  S.roundResult = { res, spent, left, carry, next };
  S.phase = 'reveal';
  S.revealed = 0;
  return true;
}
export function revealNext(S) {
  if (S.phase !== 'reveal' || S.revealed >= 3) return -1;
  const r = S.roundResult.res[S.revealed];
  S.board[r.cell] = r.win;
  S.revealed++;
  return r.cell;
}
export function finishRound(S) {
  if (S.phase !== 'reveal') return;
  while (S.revealed < 3) revealNext(S);
  const rr = S.roundResult, res = rr.res;
  S.lastPlaced = res.map(r => r.cell);
  const lines = { 1: null, 2: null };
  for (const r of res) if (!lines[r.win]) lines[r.win] = fiveLine(S, S.board, r.cell, r.win);
  S.log.push({
    round: S.round, selector: S.selector, cells: S.sel.slice(),
    bids: { 1: S.bids[B].slice(), 2: S.bids[W].slice() },
    wins: res.map(r => r.win), ties: res.map(r => r.tie),
    carry: { 1: rr.carry[B], 2: rr.carry[W] },
    timeouts: Object.assign({ sel: false, 1: false, 2: false }, S.timeouts),
  });
  let w = 0, reason = '';
  if (lines[B] && lines[W]) {
    w = S.selector;
    reason = `두 사람이 같은 라운드에 오목을 만들어 선택자인 ${colorName(w)}이 이깁니다.`;
  } else if (lines[B]) w = B;
  else if (lines[W]) w = W;
  if (w) {
    const L = lines[w];
    S.phase = 'over'; S.winner = w; S.winLine = L;
    S.endReason = reason || `${cellName(S.n, L[0])}–${cellName(S.n, L[L.length - 1])} 오목 완성 (${L.length}목)`;
  } else {
    S.phase = 'result';
  }
}
export function advanceRound(S) {
  if (S.phase !== 'result') return false;
  const rr = S.roundResult;
  for (const p of [B, W]) { S.carry[p] = rr.carry[p]; S.coins[p] = rr.next[p]; }
  S.round++;
  S.selector = other(S.selector);
  S.sel = [];
  S.bids = { 1: null, 2: null }; S.commits = { 1: null, 2: null }; S.salts = { 1: null, 2: null };
  S.roundResult = null; S.revealed = 0; S.phase = 'select';
  S.timeouts = { sel: false, 1: false, 2: false }; S.deadline = null;
  if (!triples(S).length) {
    S.phase = 'over'; S.winner = 0; S.winLine = [];
    S.endReason = '더 고를 수 있는 빈 3칸이 없어 무승부입니다.';
  }
  return true;
}
