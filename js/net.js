// 온라인 1:1 연결. 방장이 게임 상태를 들고, 참가자에게 전달합니다.
// 직접 연결(PeerJS/WebRTC)을 먼저 시도하고, 안 되면 공개 MQTT 브로커를 거치는 중계 연결로 넘어갑니다.
import { PEER_OPTIONS, ROOM_PREFIX, RELAY_BROKERS, MQTT_LIB, RELAY_AFTER_MS } from './config.js';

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
const randId = n => { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a, b => (b % 36).toString(36)).join(''); };

/* ---------- 중계 연결 (MQTT over WebSocket) ---------- */
let mqttLoading = null;
function loadMqtt() {
  if (window.mqtt) return Promise.resolve(window.mqtt);
  if (!mqttLoading) {
    mqttLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = MQTT_LIB;
      s.async = true;
      s.onload = () => (window.mqtt ? resolve(window.mqtt) : reject(new Error('mqtt missing')));
      s.onerror = () => { mqttLoading = null; reject(new Error('mqtt load failed')); };
      document.head.appendChild(s);
    });
  }
  return mqttLoading;
}
async function relayBase(code) {
  // 방 코드를 그대로 드러내지 않도록 해시한 주제(topic)를 쓴다
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('bidomok-relay-v1|' + code));
  return 'bidomok/v1/' + Array.from(new Uint8Array(buf).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
}
// 방장은 '/h', 참가자는 '/g' 주제를 구독한다. 여러 브로커에 같은 메시지를 보내고 받은 쪽에서 중복을 걸러낸다.
class Relay {
  constructor(code, role, onMessage, onState) {
    this.code = code; this.role = role; this.onMessage = onMessage; this.onState = onState;
    this.clients = []; this.seen = new Set(); this.seenQ = []; this.base = ''; this.failed = false; this.dead = false;
  }
  async start() {
    try {
      const mqtt = await loadMqtt();
      this.base = await relayBase(this.code);
      if (this.dead) return;
      const mine = this.base + (this.role === 'host' ? '/h' : '/g');
      for (const url of RELAY_BROKERS) {
        const c = mqtt.connect(url, { clean: true, connectTimeout: 8000, reconnectPeriod: 3000, keepalive: 30, clientId: 'bidomok_' + randId(12) });
        c.on('connect', () => { c.subscribe(mine, { qos: 1 }, () => this.emit()); });
        c.on('close', () => this.emit());
        c.on('error', () => { /* 다른 브로커가 이어받음 */ });
        c.on('message', (topic, payload) => this.receive(payload));
        this.clients.push(c);
      }
    } catch (e) {
      this.failed = true;
      this.emit();
    }
  }
  get ready() { return this.clients.some(c => c.connected); }
  emit() { if (!this.dead && this.onState) this.onState(this.ready); }
  receive(payload) {
    let m;
    try { m = JSON.parse(payload.toString()); } catch (e) { return; }
    if (!m || typeof m.i !== 'string' || this.seen.has(m.i)) return;
    this.seen.add(m.i); this.seenQ.push(m.i);
    if (this.seenQ.length > 600) this.seen.delete(this.seenQ.shift());
    this.onMessage(m);
  }
  publish(toRole, envelope) {
    if (!this.base) return;
    const topic = this.base + (toRole === 'host' ? '/h' : '/g');
    const body = JSON.stringify(Object.assign({ i: randId(14) }, envelope));
    const qos = envelope.d && envelope.d.t === 'ping' ? 0 : 1;
    for (const c of this.clients) if (c.connected) c.publish(topic, body, { qos });
  }
  stop() {
    this.dead = true;
    for (const c of this.clients) { try { c.end(true); } catch (e) { /* ignore */ } }
    this.clients = [];
  }
}

/* ---------- 방장 ---------- */
export class HostLink {
  constructor(code, h) {
    this.code = code; this.h = h;
    this.peer = null; this.conn = null; this.tries = 0; this.dead = false;
    this.peerReady = false; this.peerFailed = false; this.relay = null;
  }
  start() {
    this.startPeer();
    // 참가자가 언제 중계로 넘어올지 모르므로 방장은 처음부터 중계에서도 기다린다
    this.relay = new Relay(this.code, 'host', env => this.onRelay(env), ok => {
      if (ok) this.h.onReady && this.h.onReady();
      else if (this.relay.failed && this.peerFailed) this.h.onError && this.h.onError('all');
    });
    this.relay.start();
  }
  startPeer() {
    if (this.dead || !peerAvailable()) { this.peerFailed = true; return; }
    const peer = new window.Peer(ROOM_PREFIX + this.code, peerOptions());
    this.peer = peer;
    peer.on('open', () => { this.tries = 0; this.peerReady = true; this.peerFailed = false; this.h.onReady && this.h.onReady(); });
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
        setTimeout(() => this.startPeer(), 2000);
        return;
      }
      this.peerFailed = !this.peerReady;
      if (!(this.relay && this.relay.ready)) this.h.onError && this.h.onError(SIGNAL_ERRORS.includes(err.type) ? 'signal' : err.type || 'error');
    });
  }
  // 새 연결은 첫 인사(hello)를 보고 받아들인다.
  // 같은 참가자의 재접속이거나 기존 참가자가 이미 끊긴 상태면 새 연결로 갈아타고, 아니면 '방이 가득 참'.
  admit(newConn, hello, reject) {
    const busy = this.conn && this.conn.open;
    if (busy && this.h.canReplace && !this.h.canReplace(hello.cid)) { reject(); return false; }
    const old = this.conn;
    this.conn = newConn;
    if (old && old !== newConn) { try { old.close(); } catch (e) { /* ignore */ } }
    this.h.onMessage && this.h.onMessage(hello);
    return true;
  }
  accept(c) {
    c.on('data', d => {
      if (c === this.conn) { this.h.onMessage && this.h.onMessage(d); return; }
      if (!d || d.t !== 'hello') return; // 버려진 예전 연결에서 늦게 온 신호는 무시
      this.admit(c, d, () => {
        try { c.send({ t: 'full' }); } catch (e) { /* ignore */ }
        setTimeout(() => { try { c.close(); } catch (e) { /* ignore */ } }, 400);
      });
    });
    const gone = () => { if (this.conn === c) { this.conn = null; this.h.onGuestLeft && this.h.onGuestLeft(); } };
    c.on('close', gone);
    c.on('error', gone);
  }
  onRelay(env) {
    const sid = env.sid, d = env.d;
    if (typeof sid !== 'string' || !d) return;
    if (this.conn && this.conn.kind === 'relay' && this.conn.sid === sid) { this.h.onMessage && this.h.onMessage(d); return; }
    if (d.t !== 'hello') return;
    const relay = this.relay;
    const conn = { kind: 'relay', sid, open: true, send: m => relay.publish('guest', { sid, d: m }), close() { this.open = false; } };
    this.admit(conn, d, () => relay.publish('guest', { sid, d: { t: 'full' } }));
  }
  via() { return this.conn ? (this.conn.kind === 'relay' ? 'relay' : 'p2p') : ''; }
  send(m) { if (this.conn && this.conn.open) { try { this.conn.send(m); } catch (e) { /* ignore */ } } }
  destroy() {
    this.dead = true;
    try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
    if (this.relay) this.relay.stop();
  }
}

/* ---------- 참가자 ---------- */
export class GuestLink {
  constructor(code, cid, h, proto, opts) {
    this.code = code; this.cid = cid; this.h = h; this.proto = proto;
    this.peer = null; this.conn = null; this.dead = false; this.full = false;
    this.everOpen = false; this.misses = 0; this.fullTries = 0;
    this.rt = null; this.slowT = null; this.fbT = null; this.helloT = null;
    this.useRelay = !!(opts && opts.forceRelay); this.relay = null; this.sid = ''; this.relayMiss = 0;
    this.reason = this.useRelay ? 'forced' : '';
  }
  start() {
    if (this.useRelay || !peerAvailable()) { this.fallback(this.useRelay ? 'forced' : 'nolib'); return; }
    const peer = new window.Peer(peerOptions());
    this.peer = peer;
    peer.on('open', () => this.connect());
    peer.on('disconnected', () => {
      if (!this.dead && !this.useRelay && !peer.destroyed) setTimeout(() => { try { peer.reconnect(); } catch (e) { /* ignore */ } }, 1500);
    });
    peer.on('error', err => {
      if (this.dead || this.useRelay) return;
      if (err.type === 'peer-unavailable') {
        // 처음부터 없는 방이면 바로 알리고, 연결 중이던 방이면(방장 새로고침 등) 한동안 다시 시도
        this.misses++;
        if (this.everOpen && this.misses < 40) { this.retry(3000); return; }
        clearTimeout(this.slowT); clearTimeout(this.fbT);
        this.h.onNoRoom && this.h.onNoRoom();
        return;
      }
      // 연결 서버 자체에 닿지 않으면 중계로
      if (SIGNAL_ERRORS.includes(err.type)) { this.fallback('signal'); return; }
      this.h.onError && this.h.onError(err.type || 'error');
    });
    // 연결 서버 접속조차 늦으면 중계로
    clearTimeout(this.fbT);
    this.fbT = setTimeout(() => { if (!this.isOpen()) this.fallback('timeout'); }, RELAY_AFTER_MS + 3000);
  }
  isOpen() { return !!(this.conn && this.conn.open); }
  connect() {
    if (this.dead || this.full) return;
    if (this.useRelay) { this.relayHello(); return; }
    if (!this.peer || this.peer.destroyed) return;
    if (this.isOpen()) return;
    if (this.peer.disconnected) { try { this.peer.reconnect(); } catch (e) { /* ignore */ } return; }
    const c = this.peer.connect(ROOM_PREFIX + this.code, { reliable: true, serialization: 'json' });
    this.conn = c;
    clearTimeout(this.slowT);
    this.slowT = setTimeout(() => { if (!c.open && !this.dead) this.h.onSlow && this.h.onSlow(); }, 15000);
    // 직접 연결이 정해진 시간 안에 열리지 않으면 중계로 넘어간다 (모바일 데이터 등)
    clearTimeout(this.fbT);
    this.fbT = setTimeout(() => { if (!c.open && !this.dead) this.fallback('timeout'); }, RELAY_AFTER_MS);
    c.on('open', () => {
      if (this.useRelay) { try { c.close(); } catch (e) { /* ignore */ } return; }
      clearTimeout(this.slowT); clearTimeout(this.fbT);
      this.everOpen = true; this.misses = 0;
      c.send({ t: 'hello', cid: this.cid, proto: this.proto });
      this.h.onOpen && this.h.onOpen('p2p');
    });
    c.on('data', d => this.receive(d));
    const gone = () => {
      if (this.conn !== c) return;
      this.conn = null;
      if (this.dead || this.full || this.useRelay) return;
      this.h.onClose && this.h.onClose();
      this.retry(2500);
    };
    c.on('close', gone);
    c.on('error', gone);
  }
  receive(d) {
    if (d && d.t === 'full') {
      // 방장이 이전 참가자가 나간 것을 아직 모를 수 있으니 잠시 동안 다시 시도
      this.fullTries++;
      if (this.fullTries <= 5) { this.reset(3000); return; }
      this.full = true; this.h.onFull && this.h.onFull(); this.destroy();
      return;
    }
    this.fullTries = 0;
    this.h.onMessage && this.h.onMessage(d);
  }
  fallback(reason) {
    if (this.dead || this.full) return;
    if (!this.useRelay || !this.relay) {
      this.useRelay = true;
      this.reason = this.reason || reason;
      clearTimeout(this.fbT);
      const c = this.conn;
      this.conn = null;
      if (c && c.close) { try { c.close(); } catch (e) { /* ignore */ } }
      if (this.peer) { try { this.peer.destroy(); } catch (e) { /* ignore */ } this.peer = null; }
      this.h.onRelay && this.h.onRelay(this.reason);
      this.relay = new Relay(this.code, 'guest', env => this.onRelay(env), ok => {
        if (ok) this.relayHello();
        else if (this.relay && this.relay.failed) this.h.onStuck && this.h.onStuck();
      });
      this.relay.start();
      // 중계 서버에도 닿지 않으면 알린다
      clearTimeout(this.slowT);
      this.slowT = setTimeout(() => { if (!this.isOpen() && !this.dead) this.h.onStuck && this.h.onStuck(); }, 15000);
    }
  }
  relayHello() {
    if (this.dead || this.full || !this.relay || !this.relay.ready || this.isOpen()) return;
    if (!this.sid) this.sid = randId(12);
    this.relay.publish('host', { sid: this.sid, d: { t: 'hello', cid: this.cid, proto: this.proto } });
    clearTimeout(this.helloT);
    this.helloT = setTimeout(() => {
      if (this.isOpen() || this.dead) return;
      this.relayMiss++;
      if (!this.everOpen && this.relayMiss === 5) this.h.onStuck && this.h.onStuck();
      this.relayHello();
    }, 3000);
  }
  onRelay(env) {
    if (!env || env.sid !== this.sid || !env.d) return;
    if (!this.isOpen() && env.d.t !== 'full') {
      clearTimeout(this.helloT); clearTimeout(this.slowT);
      this.everOpen = true; this.relayMiss = 0;
      const relay = this.relay, sid = this.sid;
      this.conn = { kind: 'relay', open: true, send: m => relay.publish('host', { sid, d: m }), close() { this.open = false; } };
      this.h.onOpen && this.h.onOpen('relay');
    }
    this.receive(env.d);
  }
  via() { return this.conn && this.conn.open ? (this.conn.kind === 'relay' ? 'relay' : 'p2p') : ''; }
  retry(ms) { clearTimeout(this.rt); this.rt = setTimeout(() => this.connect(), ms); }
  // 방장이 나갔거나 신호가 끊겼을 때: 지금 연결을 버리고 다시 붙는다
  reset(ms) {
    const c = this.conn;
    this.conn = null;
    if (c && c.close) { try { c.close(); } catch (e) { /* ignore */ } }
    if (this.useRelay) this.sid = ''; // 중계는 새 세션으로 다시 인사
    if (!this.dead && !this.full) this.retry(ms || 1500);
  }
  send(m) { if (this.conn && this.conn.open) { try { this.conn.send(m); } catch (e) { /* ignore */ } } }
  destroy() {
    this.dead = true;
    clearTimeout(this.rt); clearTimeout(this.slowT); clearTimeout(this.fbT); clearTimeout(this.helloT);
    try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
    if (this.relay) this.relay.stop();
  }
}
