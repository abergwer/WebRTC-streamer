/* global io */
// Viewer: receives a server-initiated WebRTC offer and answers it.
// The signaling protocol (server -> viewer is the only direction we need now):
//   client -> server: 'viewer'                 — "I want to watch"
//   server -> client: 'offer', description     — SDP offer
//   client -> server: 'answer', description    — SDP answer
//   both ways:        'candidate', candidate   — trickle ICE

const socket = io();
const remote = document.getElementById('remote');
const statusEl = document.getElementById('status');

const rtcConfig = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

let pc = null;

function setStatus(msg) {
  statusEl.textContent = msg;
}

function newPeer() {
  if (pc) {
    try { pc.close(); } catch (_) {}
  }
  pc = new RTCPeerConnection(rtcConfig);

  pc.ontrack = (event) => {
    console.log('[viewer] ontrack', event.track.kind);
    const stream = event.streams && event.streams[0];
    if (stream) {
      if (remote.srcObject !== stream) remote.srcObject = stream;
    } else {
      let s = remote.srcObject;
      if (!s) {
        s = new MediaStream();
        remote.srcObject = s;
      }
      s.addTrack(event.track);
    }
    remote.play().catch((err) => console.warn('play() rejected:', err));
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) socket.emit('candidate', event.candidate);
  };

  pc.onconnectionstatechange = () => {
    setStatus(`Connection: ${pc.connectionState}`);
  };

  return pc;
}

socket.on('connect', () => {
  setStatus('Asking server for a stream…');
  socket.emit('viewer');
});

socket.on('offer', async (description) => {
  const peer = newPeer();
  await peer.setRemoteDescription(description);
  const answer = await peer.createAnswer();
  await peer.setLocalDescription(answer);
  socket.emit('answer', peer.localDescription);
});

socket.on('candidate', async (candidate) => {
  if (!pc) return;
  try {
    await pc.addIceCandidate(candidate);
  } catch (err) {
    console.error('addIceCandidate failed:', err);
  }
});

socket.on('disconnect', () => {
  setStatus('Disconnected from server.');
  if (pc) { try { pc.close(); } catch (_) {} pc = null; }
  remote.srcObject = null;
});
