// 컴퓨터 상대. 판만 보고 칸을 고르고 입찰합니다(상대가 이번에 건 금액은 보지 않습니다).
//
// 입찰: 한 라운드 경매를 '동시에 내는 두 사람 게임'으로 본다. 내 입찰 조합 × 상대 입찰 조합 전부의 결과를
//       계산하고(이득 = 판 모양 점수 + 다음 라운드 '한 칸이면 오목' 위협 + 남는 코인의 가치),
//       후회 최소화(regret matching)로 균형 전략을 구해 그 확률대로 입찰한다. 그래서 몰빵·분산이 섞여 읽히지 않는다.
// 칸 선택: 유망한 3칸 후보마다 위 경매의 균형 가치를 계산해 가장 유리한 3칸을 고른다.
import { other, geo, triples, fiveLine, carryOf, nextCoins } from './rules.js';

const WS = [0, 2, 12, 70, 700, 100000];
const WIN = 1e6;            // 이번 라운드에 오목이 확정되는 결과
const T_DECISIVE = 400000;  // 다음 라운드에 거의 확실히 오목이 되는 위협
const T_STRONG = 80000;
const T_LIGHT = 10000;

/* ---------- 판 평가 ---------- */
function winScore(board, w, me) {
  let a = 0, o = 0;
  for (let k = 0; k < 5; k++) { const v = board[w[k]]; if (v === me) a++; else if (v) o++; }
  if (a && o) return 0;
  if (a) return WS[a];
  if (o) return -1.25 * WS[o];
  return 0;
}
function evalDelta(S, board, cells, cols, me) {
  const { wins, cellWin } = geo(S.n);
  const ids = new Set();
  for (const c of cells) for (const id of cellWin[c]) ids.add(id);
  let before = 0;
  ids.forEach(id => { before += winScore(board, wins[id], me); });
  cells.forEach((c, k) => { board[c] = cols[k]; });
  let after = 0;
  ids.forEach(id => { after += winScore(board, wins[id], me); });
  cells.forEach(c => { board[c] = 0; });
  return after - before;
}
// p가 한 칸만 더 놓으면 오목이 되는 빈칸들
function winningCells(S, board, p) {
  const { wins } = geo(S.n);
  const found = new Set();
  for (const w of wins) {
    let cnt = 0, empty = -1, blocked = false;
    for (let k = 0; k < 5; k++) {
      const v = board[w[k]];
      if (v === p) cnt++;
      else if (v) { blocked = true; break; }
      else empty = w[k];
    }
    if (blocked || cnt !== 4 || found.has(empty)) continue;
    board[empty] = p;
    if (fiveLine(S, board, empty, p)) found.add(empty);
    board[empty] = 0;
  }
  return found;
}
// 3칸의 8가지 낙찰 결과(비트 k = 내가 k번 칸을 가져감)마다 판 점수, 즉시 승패, 다음 라운드 위협을 미리 계산
function analyze(S, me, cells) {
  const op = other(me), board = S.board.slice(), outs = [];
  for (let m = 0; m < 8; m++) {
    const cols = cells.map((_, k) => ((m >> k) & 1 ? me : op));
    const val = evalDelta(S, board, cells, cols, me);
    cells.forEach((c, k) => { board[c] = cols[k]; });
    let meF = false, opF = false;
    cells.forEach((c, k) => {
      if (cols[k] === me) { if (!meF && fiveLine(S, board, c, me)) meF = true; }
      else if (!opF && fiveLine(S, board, c, op)) opF = true;
    });
    let res = 0;
    if (meF && opF) res = S.selector === me ? 1 : -1; else if (meF) res = 1; else if (opF) res = -1;
    const wMe = res ? 0 : winningCells(S, board, me).size;
    const wOp = res ? 0 : winningCells(S, board, op).size;
    cells.forEach(c => { board[c] = 0; });
    outs.push({ m, val, res, wMe, wOp });
  }
  return outs;
}
// 다음 라운드 선택자가 '한 칸이면 오목'을 쥐면, 그 칸을 골라 올인해 동점 우선으로 가져간다.
// 선택자가 아닌 쪽의 위협은 상대가 그 칸을 골라 막을 수 있어 약하다. 코인이 더 많아야 뒤집을 수 있다.
function threat(o, nsMe, myNext, opNext) {
  let t = 0;
  if (nsMe) {
    if (o.wMe >= 1) t += (myNext >= opNext || o.wMe >= 2) ? T_DECISIVE : T_STRONG;
    if (o.wOp >= 2) t -= T_STRONG;
    else if (o.wOp === 1) t -= myNext >= opNext ? T_LIGHT : T_STRONG;
  } else {
    if (o.wOp >= 1) t -= (opNext >= myNext || o.wOp >= 2) ? T_DECISIVE : T_STRONG;
    if (o.wMe >= 2) t += T_STRONG;
    else if (o.wMe === 1) t += opNext >= myNext ? T_LIGHT : T_STRONG;
  }
  return t;
}
function util(o, nsMe, myNext, opNext, fv) {
  if (o.res === 1) return WIN;
  if (o.res === -1) return -WIN;
  return o.val + threat(o, nsMe, myNext, opNext) + fv * (myNext - opNext);
}
// 다음 라운드 코인 1개의 가치. 남긴 코인은 절반만 이월되니 아끼는 이득은 크지 않다.
const coinValue = S => 25 * 10 / Math.max(1, S.rules.grant);

/* ---------- 경매를 두 사람 게임으로 풀기 ---------- */
// 낼 수 있는 입찰 조합들. 코인이 많으면 간격을 두고 본다(올인 금액은 항상 포함).
function strategies(S, C, points) {
  const step = Math.max(1, Math.ceil(C / (points - 1)));
  const V = [];
  for (let x = 0; x <= C; x += step) V.push(x);
  if (V[V.length - 1] !== C) V.push(C);
  const list = [];
  for (const a of V) for (const b of V) {
    if (a + b > C) break;
    for (const c of V) {
      if (a + b + c > C) break;
      list.push({ b: [a, b, c], next: nextCoins(S.rules, carryOf(C - a - b - c)) });
    }
  }
  return list;
}
// 행 = 내 입찰, 열 = 상대 입찰, 값 = 내 이득
function payoffMatrix(S, me, outs, mine, theirs) {
  const selMe = S.selector === me, nsMe = other(S.selector) === me, fv = coinValue(S);
  const n = mine.length, m = theirs.length, A = new Float64Array(n * m);
  for (let i = 0; i < n; i++) {
    const a = mine[i].b, an = mine[i].next, off = i * m;
    for (let j = 0; j < m; j++) {
      const o = theirs[j].b;
      let mask = 0;
      for (let k = 0; k < 3; k++) if (a[k] > o[k] || (a[k] === o[k] && selMe)) mask |= 1 << k;
      A[off + j] = util(outs[mask], nsMe, an, theirs[j].next, fv);
    }
  }
  return A;
}
// 후회 최소화(RM+)로 제로섬 게임의 균형을 근사한다. 반환: 내 혼합 전략, 그때의 기대 이득
function solve(A, n, m, iters) {
  const rRow = new Float64Array(n), rCol = new Float64Array(m);
  const avgRow = new Float64Array(n), avgCol = new Float64Array(m);
  let p = new Float64Array(n).fill(1 / n), q = new Float64Array(m).fill(1 / m);
  const uRow = new Float64Array(n), uCol = new Float64Array(m);
  const norm = (r, len) => {
    let s = 0;
    for (let i = 0; i < len; i++) s += r[i];
    const out = new Float64Array(len);
    if (s <= 0) { out.fill(1 / len); return out; }
    for (let i = 0; i < len; i++) out[i] = r[i] / s;
    return out;
  };
  for (let t = 1; t <= iters; t++) {
    let ev = 0;
    for (let i = 0; i < n; i++) {
      let s = 0;
      const off = i * m;
      for (let j = 0; j < m; j++) s += A[off + j] * q[j];
      uRow[i] = s; ev += p[i] * s;
    }
    for (let i = 0; i < n; i++) rRow[i] = Math.max(0, rRow[i] + uRow[i] - ev);
    p = norm(rRow, n);
    uCol.fill(0);
    for (let i = 0; i < n; i++) {
      const pi = p[i];
      if (!pi) continue;
      const off = i * m;
      for (let j = 0; j < m; j++) uCol[j] += pi * A[off + j];
    }
    let evc = 0;
    for (let j = 0; j < m; j++) evc += q[j] * uCol[j];
    for (let j = 0; j < m; j++) rCol[j] = Math.max(0, rCol[j] + evc - uCol[j]); // 상대는 내 이득을 줄이려 한다
    q = norm(rCol, m);
    for (let i = 0; i < n; i++) avgRow[i] += t * p[i];
    for (let j = 0; j < m; j++) avgCol[j] += t * q[j];
  }
  const P = norm(avgRow, n), Q = norm(avgCol, m);
  let value = 0;
  for (let i = 0; i < n; i++) {
    if (!P[i]) continue;
    const off = i * m;
    let s = 0;
    for (let j = 0; j < m; j++) s += A[off + j] * Q[j];
    value += P[i] * s;
  }
  return { p: P, value };
}
function auction(S, me, cells, points, iters) {
  const outs = analyze(S, me, cells);
  const mine = strategies(S, S.coins[me], points), theirs = strategies(S, S.coins[other(me)], points);
  const A = payoffMatrix(S, me, outs, mine, theirs);
  return Object.assign(solve(A, mine.length, theirs.length, iters), { mine });
}
function sampleStrategy(list, p) {
  // 1% 미만의 잔여 확률은 버리고 다시 정규화한 뒤 뽑는다
  let total = 0;
  for (let i = 0; i < p.length; i++) if (p[i] >= 0.01) total += p[i];
  let x = Math.random() * total;
  for (let i = 0; i < p.length; i++) {
    if (p[i] < 0.01) continue;
    x -= p[i];
    if (x <= 0) return list[i].b.slice();
  }
  let best = 0;
  for (let i = 1; i < p.length; i++) if (p[i] > p[best]) best = i;
  return list[best].b.slice();
}

export function aiBid(S, me) {
  if (S.coins[me] <= 0) return [0, 0, 0];
  const r = auction(S, me, S.sel, 16, 160);
  return sampleStrategy(r.mine, r.p);
}

/* ---------- 3칸 고르기 ---------- */
export function aiSelect(S, me) {
  const op = other(me), board = S.board.slice(), mid = (S.n - 1) / 2;
  const all = triples(S, board);
  if (!all.length) return [];
  const empty = !board.some(Boolean);
  // 1차: 빠른 점수로 후보 추리기 (나에게 좋고, 상대에게도 중요한 곳)
  const scored = all.map(t => {
    const dMe = evalDelta(S, board, t, [me, me, me], me);
    const dOp = evalDelta(S, board, t, [op, op, op], me);
    let dist = 0;
    for (const i of t) dist += Math.hypot(Math.floor(i / S.n) - mid, (i % S.n) - mid);
    return { t, s: dMe - 0.6 * dOp - dist * (empty ? 3 : 0.4) + Math.random() * 4 };
  });
  scored.sort((a, b) => b.s - a.s);
  const cand = scored.slice(0, 12).map(x => x.t);
  // '한 칸이면 오목'인 칸(내 것이든 상대 것이든)을 지나는 3칸은 꼭 후보에 넣는다
  const hot = new Set([...winningCells(S, board, me), ...winningCells(S, board, op)]);
  if (hot.size) {
    let extra = 0;
    for (const x of scored) {
      if (extra >= 10) break;
      if (x.t.some(i => hot.has(i)) && !cand.includes(x.t)) { cand.push(x.t); extra++; }
    }
  }
  // 2차: 후보마다 경매의 균형 가치를 (조금 성긴 금액 간격으로) 계산해 가장 유리한 3칸
  let best = cand[0], bestV = -Infinity;
  for (const t of cand) {
    const v = auction(S, me, t, 9, 70).value + Math.random() * 3;
    if (v > bestV) { bestV = v; best = t; }
  }
  return best.slice();
}
