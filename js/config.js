// 온라인 대전 연결 설정
//
// 1) 직접 연결(P2P): PeerJS 공개 시그널링 서버(0.peerjs.com)와 STUN 서버로 두 브라우저를 WebRTC로 바로 잇습니다.
// 2) 중계 연결: 직접 연결이 RELAY_AFTER_MS 안에 열리지 않으면(모바일 데이터, 일부 공유기·회사망 등)
//    공개 MQTT 브로커를 거쳐 웹소켓으로 메시지를 주고받습니다. 가입이 필요 없습니다.

export const PEER_OPTIONS = {
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
      // TURN 서버가 있으면 여기에 추가하면 직접 연결 성공률이 더 올라갑니다.
      // { urls: 'turn:turn.example.com:3478', username: 'USER', credential: 'PASSWORD' },
    ],
  },
  // 직접 띄운 PeerServer를 쓰려면: host: 'peer.example.com', port: 443, path: '/', secure: true,
};

// 같은 PeerJS 서버를 쓰는 다른 서비스와 방 ID가 겹치지 않게 붙이는 접두사
export const ROOM_PREFIX = 'bidomok-v1-';

// 중계 연결: 공개 MQTT 브로커 (웹소켓). 여러 곳에 동시에 붙어서 한 곳이 죽어도 이어지게 합니다.
export const RELAY_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];
export const MQTT_LIB = 'https://cdn.jsdelivr.net/npm/mqtt@5.10.3/dist/mqtt.min.js';
export const RELAY_AFTER_MS = 5000; // 직접 연결을 이만큼 기다린 뒤 중계로 넘어간다
