// 온라인 1:1 연결 (PeerJS / WebRTC). 방장이 게임 상태를 들고, 참가자에게 전달합니다.
import { PEER_OPTIONS, ROOM_PREFIX } from './config.js';

const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 헷갈리는 I, L, O, 0, 1 제외
const SIGNAL_ERRORS = ['network', 'server-error', 'socket-error', 'socket-closed'];

export function makeRoomCode() {
  const r = new Uint8Array(5);
  crypto.getRandomValues(r);
  return Array.from(r, x => ALPHA[x % ALPHA.length]).join('');
}
export const normalizeCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
export const peerAvailable = () => typeof window.Peer === 'function';
const peerOptions = () => Object.assign({ debug: 1 }, PEER_OPTIONS);

export class HostLink {
  constructor(code, h) {
    this.code = code; this.h = h;
    this.peer = null; this.conn = null; this.tries = 0; this.dead = false;
  }
  start() {
    if (this.dead) return;
    const peer = new window.Peer(ROOM_PREFIX + this.code, peerOptions());
    this.peer = peer;
    peer.on('open', () => { this.tries = 0; this.h.onReady && this.h.onReady(); });
    peer.on('connection', c => this.accept(c));
    peer.on('disconnected', () => {
      if (!this.dead && !peer.destroyed) setTimeout(() => { try { peer.reconnect(); } catch (e) { /* retry later */ } }, 1500);
    });
    peer.on('error', err => {
      if (this.dead) return;
      // 새로고침 직후에는 이전 창이 아직 같은 방 ID를 쥐고 있을 수 있어 잠시 뒤 다시 시도
      if (err.type === 'unavailable-id' && this.tries < 15) {
        this.tries++;
        try { peer.destroy(); } catch (e) { /* ignore */ }
        setTimeout(() => this.start(), 2000);
        return;
      }
      this.h.onError && this.h.onError(SIGNAL_ERRORS.includes(err.type) ? 'signal' : err.type || 'error');
    });
  }
  // 새 연결은 첫 인사(hello)를 보고 받아들인다.
  // 같은 참가자의 재접속이거나 기존 참가자가 이미 끊긴 상태면 새 연결로 갈아타고, 아니면 '방이 가득 참'.
  accept(c) {
    c.on('data', d => {
      if (c === this.conn) { this.h.onMessage && this.h.onMessage(d); return; }
      if (!d || d.t !== 'hello') return; // 버려진 예전 연결에서 늦게 온 신호는 무시
      const busy = this.conn && this.conn.open;
      if (busy && this.h.canReplace && !this.h.canReplace(d.cid)) {
        try { c.send({ t: 'full' }); } catch (e) { /* ignore */ }
        setTimeout(() => { try { c.close(); } catch (e) { /* ignore */ } }, 400);
        return;
      }
      const old = this.conn;
      this.conn = c;
      if (old && old !== c) { try { old.close(); } catch (e) { /* ignore */ } }
      this.h.onMessage && this.h.onMessage(d);
    });
    const gone = () => { if (this.conn === c) { this.conn = null; this.h.onGuestLeft && this.h.onGuestLeft(); } };
    c.on('close', gone);
    c.on('error', gone);
  }
  send(m) { if (this.conn && this.conn.open) { try { this.conn.send(m); } catch (e) { /* ignore */ } } }
  destroy() { this.dead = true; try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ } }
}

export class GuestLink {
  constructor(code, cid, h, proto) {
    this.code = code; this.cid = cid; this.h = h; this.proto = proto;
    this.peer = null; this.conn = null; this.dead = false; this.full = false;
    this.everOpen = false; this.misses = 0; this.rt = null; this.slowT = null;
  }
  start() {
    const peer = new window.Peer(peerOptions());
    this.peer = peer;
    peer.on('open', () => this.connect());
    peer.on('disconnected', () => {
      if (!this.dead && !peer.destroyed) setTimeout(() => { try { peer.reconnect(); } catch (e) { /* ignore */ } }, 1500);
    });
    peer.on('error', err => {
      if (this.dead) return;
      if (err.type === 'peer-unavailable') {
        // 처음부터 없는 방이면 바로 알리고, 연결 중이던 방이면(방장 새로고침 등) 한동안 다시 시도
        this.misses++;
        if (this.everOpen && this.misses < 40) { this.retry(3000); return; }
        clearTimeout(this.slowT);
        this.h.onNoRoom && this.h.onNoRoom();
        return;
      }
      if (SIGNAL_ERRORS.includes(err.type)) { this.h.onError && this.h.onError('signal'); this.retry(4000); return; }
      this.h.onError && this.h.onError(err.type || 'error');
    });
  }
  connect() {
    if (this.dead || this.full || !this.peer || this.peer.destroyed) return;
    if (this.conn && this.conn.open) return;
    if (this.peer.disconnected) { try { this.peer.reconnect(); } catch (e) { /* ignore */ } return; }
    const c = this.peer.connect(ROOM_PREFIX + this.code, { reliable: true, serialization: 'json' });
    this.conn = c;
    clearTimeout(this.slowT);
    this.slowT = setTimeout(() => { if (!c.open && !this.dead) this.h.onSlow && this.h.onSlow(); }, 12000);
    c.on('open', () => {
      clearTimeout(this.slowT);
      this.everOpen = true; this.misses = 0;
      c.send({ t: 'hello', cid: this.cid, proto: this.proto });
      this.h.onOpen && this.h.onOpen();
    });
    c.on('data', d => {
      if (d && d.t === 'full') {
        // 방장이 이전 참가자가 나간 것을 아직 모를 수 있으니 잠시 동안 다시 시도
        this.fullTries = (this.fullTries || 0) + 1;
        if (this.fullTries <= 5) { this.reset(3000); return; }
        this.full = true; this.h.onFull && this.h.onFull(); this.destroy();
        return;
      }
      this.fullTries = 0;
      this.h.onMessage && this.h.onMessage(d);
    });
    const gone = () => {
      if (this.conn !== c) return;
      this.conn = null;
      if (this.dead || this.full) return;
      this.h.onClose && this.h.onClose();
      this.retry(2500);
    };
    c.on('close', gone);
    c.on('error', gone);
  }
  retry(ms) { clearTimeout(this.rt); this.rt = setTimeout(() => this.connect(), ms); }
  // 방장이 나갔거나 신호가 끊겼을 때: 지금 연결을 버리고 다시 붙는다
  reset(ms) {
    const c = this.conn;
    this.conn = null;
    if (c) { try { c.close(); } catch (e) { /* ignore */ } }
    if (!this.dead && !this.full) this.retry(ms || 1500);
  }
  send(m) { if (this.conn && this.conn.open) { try { this.conn.send(m); } catch (e) { /* ignore */ } } }
  destroy() {
    this.dead = true;
    clearTimeout(this.rt); clearTimeout(this.slowT);
    try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
  }
}
