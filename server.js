// Server-side WebRTC streamer.
// - Decodes video.mp4 with the bundled ffmpeg binary into raw frames.
// - Feeds them to node-webrtc, which produces real WebRTC tracks.
// - For every browser viewer that connects, opens an RTCPeerConnection,
//   adds cloned tracks, and exchanges SDP/ICE over Socket.IO.
//
// There is no longer a browser-side broadcaster — the Node process IS the
// broadcaster.

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { RTCPeerConnection } = require('@roamhq/wrtc');

const { startBroadcaster } = require('./broadcaster');

const PORT = process.env.PORT || 3000;
const VIDEO_PATH = path.join(__dirname, 'missile2.webm');

if (!fs.existsSync(VIDEO_PATH)) {
  console.error(`Video file not found at ${VIDEO_PATH}`);
  process.exit(1);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

// Allow CORS from any origin.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- Start the server-side broadcaster --------------------------------------
const { videoSource, audioSource, stop: stopBroadcaster } = startBroadcaster(
  VIDEO_PATH,
  { loop: true, logFfmpeg: false },
);

const rtcConfig = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

// socket.id -> { pc, videoTrack, audioTrack }
const peers = new Map();

async function makePeerFor(socket) {
  const pc = new RTCPeerConnection(rtcConfig);

  // Each viewer gets its own track cloned from the shared source.
  const videoTrack = videoSource.createTrack();
  pc.addTrack(videoTrack);
  const audioTrack = audioSource ? audioSource.createTrack() : null;
  if (audioTrack) pc.addTrack(audioTrack);

  peers.set(socket.id, { pc, videoTrack, audioTrack });

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) socket.emit('candidate', candidate);
  };

  pc.onconnectionstatechange = () => {
    console.log(`[pc:${socket.id.slice(0, 6)}] ${pc.connectionState}`);
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
      cleanupPeer(socket.id);
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  socket.emit('offer', pc.localDescription);
}

function cleanupPeer(socketId) {
  const entry = peers.get(socketId);
  if (!entry) return;
  try { entry.videoTrack.stop(); } catch {}
  if (entry.audioTrack) { try { entry.audioTrack.stop(); } catch {} }
  try { entry.pc.close(); } catch {}
  peers.delete(socketId);
}

io.on('connection', (socket) => {
  console.log(`[io] connected ${socket.id}`);

  socket.on('viewer', async () => {
    try {
      await makePeerFor(socket);
    } catch (err) {
      console.error('[io] makePeerFor failed:', err);
    }
  });

  socket.on('answer', async (description) => {
    const entry = peers.get(socket.id);
    if (!entry) return;
    try {
      await entry.pc.setRemoteDescription(description);
    } catch (err) {
      console.error('setRemoteDescription failed:', err);
    }
  });

  socket.on('candidate', async (candidate) => {
    const entry = peers.get(socket.id);
    if (!entry) return;
    try {
      await entry.pc.addIceCandidate(candidate);
    } catch (err) {
      console.error('addIceCandidate failed:', err);
    }
  });

  socket.on('disconnect', () => {
    console.log(`[io] disconnected ${socket.id}`);
    cleanupPeer(socket.id);
  });
});

function shutdown() {
  console.log('\nShutting down…');
  for (const id of Array.from(peers.keys())) cleanupPeer(id);
  stopBroadcaster();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, () => {
  console.log(`Server listening at http://localhost:${PORT}`);
  console.log(`  Viewer: http://localhost:${PORT}/viewer.html`);
});
