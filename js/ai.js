// 컴퓨터 상대. 판만 보고 칸을 고르고 입찰합니다(상대 입찰액은 보지 않습니다).
import { other, sum, geo, triples, fiveLine } from './rules.js';

const WS = [0, 2, 12, 70, 700, 100000];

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

export function aiSelect(S, me) {
  const op = other(me), board = S.board.slice(), mid = (S.n - 1) / 2;
  let best = null, bs = -Infinity;
  for (const t of triples(S, board)) {
    const dMe = evalDelta(S, board, t, [me, me, me], me);
    const dOp = evalDelta(S, board, t, [op, op, op], me);
    let dist = 0;
    for (const i of t) dist += Math.hypot(Math.floor(i / S.n) - mid, (i % S.n) - mid);
    const s = dMe + 0.25 * Math.max(dOp, -2500) - dist * 1.5 + Math.random() * 10;
    if (s > bs) { bs = s; best = t; }
  }
  return best ? best.slice() : [];
}

export function aiBid(S, me) {
  const op = other(me), cells = S.sel.slice(), isSel = S.selector === me;
  const my = S.coins[me], opc = S.coins[op];
  const need = opc + (isSel ? 0 : 1); // 이 금액이면 그 칸은 확실히 이김
  const board = S.board.slice();
  const outs = [];
  for (let m = 0; m < 8; m++) {
    const cols = cells.map((_, k) => ((m >> k) & 1 ? me : op));
    const val = evalDelta(S, board, cells, cols, me);
    cells.forEach((c, k) => { board[c] = cols[k]; });
    let meF = false, opF = false;
    cells.forEach((c, k) => {
      if (cols[k] === me) { if (fiveLine(S, board, c, me)) meF = true; }
      else if (fiveLine(S, board, c, op)) opF = true;
    });
    cells.forEach(c => { board[c] = 0; });
    let res = 0;
    if (meF && opF) res = isSel ? 1 : -1; else if (meF) res = 1; else if (opF) res = -1;
    outs.push({ m, val, res });
  }
  const pop = m => (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1);
  const ORDER = [0, 1, 2, 4, 3, 5, 6, 7];
  const supers = H => outs.filter(o => (o.m & H) === H);
  const affordable = H => pop(H) * need <= my;
  const force = H => [0, 1, 2].map(k => ((H >> k) & 1 ? need : 0));

  // 1. 확실히 오목을 만들 수 있으면 그만큼만 건다
  for (const H of ORDER) if (affordable(H) && supers(H).every(o => o.res === 1)) return force(H);
  // 2. 상대가 여기서 오목을 만들 수 있으면 막는다
  if (outs.some(o => o.res === -1)) {
    let bestH = -1, bestV = -Infinity;
    for (const H of ORDER) {
      if (bestH >= 0 && pop(H) > pop(bestH)) break;
      if (affordable(H) && supers(H).every(o => o.res !== -1)) {
        const sp = supers(H), v = sum(sp.map(o => o.val)) / sp.length;
        if (v > bestV) { bestV = v; bestH = H; }
      }
    }
    if (bestH >= 0) return force(bestH);
    const crit = [0, 0, 0];
    outs.forEach(o => { if (o.res === -1) for (let k = 0; k < 3; k++) if (!((o.m >> k) & 1)) crit[k]++; });
    const top = Math.max(...crit), ks = [0, 1, 2].filter(k => crit[k] === top);
    const b = [0, 0, 0];
    b[ks[Math.floor(Math.random() * ks.length)]] = my;
    return b;
  }
  // 3. 평범한 라운드: 칸의 가치만큼 나눠 건다. 남긴 코인은 절반만 이월되니 아끼는 이득이 작다.
  const mv = [0, 1, 2].map(k => {
    let s = 0;
    for (const o of outs) if (!((o.m >> k) & 1)) s += outs[o.m | (1 << k)].val - o.val;
    return s / 4;
  });
  const stake = sum(mv.map(v => Math.max(0, v)));
  const frac = Math.min(1, (0.25 + 0.75 * (1 - Math.exp(-stake / 1200))) * (0.8 + Math.random() * 0.4));
  const budget = Math.min(my, Math.round(my * frac));
  const cap = Math.min(my, need);
  const w = mv.map(v => Math.max(0, v) + 1), ws = sum(w);
  const b = w.map(x => Math.min(cap, Math.floor((budget * x) / ws)));
  let left = budget - sum(b);
  for (const k of [0, 1, 2].sort((a, c) => w[c] - w[a])) {
    const add = Math.min(left, cap - b[k]);
    if (add > 0) { b[k] += add; left -= add; }
  }
  return b;
}
