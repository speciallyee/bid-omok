// 온라인 대전 연결 설정
//
// 기본값은 PeerJS 공개 시그널링 서버(0.peerjs.com)와 Google STUN 서버입니다.
// 별도 서버 없이 두 브라우저를 WebRTC로 직접 연결합니다.
//
// 회사·학교망처럼 P2P 연결이 막힌 곳에서도 붙게 하려면 TURN 서버를 iceServers에 추가하세요.
// (예: metered.ca 무료 TURN, 직접 띄운 coturn 등)
export const PEER_OPTIONS = {
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      // { urls: 'turn:turn.example.com:3478', username: 'USER', credential: 'PASSWORD' },
    ],
  },
  // 직접 띄운 PeerServer를 쓰려면 아래 주석을 풀고 주소를 바꾸세요.
  // host: 'peer.example.com', port: 443, path: '/', secure: true,
};

// 같은 PeerJS 서버를 쓰는 다른 서비스와 방 ID가 겹치지 않게 붙이는 접두사
export const ROOM_PREFIX = 'bidomok-v1-';
