/* global io */
// Broadcaster: plays video.mp4 locally and shares the captured MediaStream
// with every connecting viewer via its own RTCPeerConnection.

const socket = io();
const video = document.getElementById('source');
const startBtn = document.getElementById('startBtn');
const statusEl = document.getElementById('status');

const peers = new Map(); // viewerId -> RTCPeerConnection
let localStream = null;

const rtcConfig = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

function setStatus(msg) {
  statusEl.textContent = msg;
}

async function waitForReady() {
  // HAVE_CURRENT_DATA (2) or above means there's a decoded frame available,
  // which is required for captureStream() to actually produce a video track.
  if (video.readyState >= 2) return;
  await new Promise((resolve) => {
    video.addEventListener('loadeddata', resolve, { once: true });
  });
}

startBtn.addEventListener('click', async () => {
  setStatus('Loading video…');

  // Kick off load + playback. play() must be awaited inside the user gesture
  // so the browser allows it (autoplay policy).
  try {
    await video.play();
  } catch (err) {
    console.warn('video.play() rejected:', err);
    setStatus('Could not play video.mp4 — check the file is in the project root.');
    return;
  }

  await waitForReady();

  const capture =
    typeof video.captureStream === 'function'
      ? video.captureStream.bind(video)
      : typeof video.mozCaptureStream === 'function'
      ? video.mozCaptureStream.bind(video)
      : null;

  if (!capture) {
    setStatus('This browser does not support captureStream().');
    return;
  }

  localStream = capture();
  console.log('[broadcast] captured tracks:', localStream.getTracks());

  // Some browsers add tracks asynchronously after the first frame is rendered.
  if (localStream.getTracks().length === 0) {
    await new Promise((resolve) => {
      const done = () => {
        localStream.removeEventListener('addtrack', done);
        resolve();
      };
      localStream.addEventListener('addtrack', done);
      // Safety timeout so we don't hang forever.
      setTimeout(done, 1500);
    });
    console.log('[broadcast] tracks after wait:', localStream.getTracks());
  }

  if (localStream.getTracks().length === 0) {
    setStatus('captureStream() returned no tracks. The MP4 may be in an unsupported codec for this browser.');
    return;
  }

  socket.emit('broadcaster');
  startBtn.disabled = true;
  setStatus(`Broadcasting (${localStream.getTracks().length} track[s]). Waiting for viewers…`);
});

socket.on('connect', () => {
  // If the page is reloaded while video is already playing, allow restart.
  if (localStream) socket.emit('broadcaster');
});

socket.on('viewer', async (viewerId) => {
  if (!localStream) {
    console.warn('[broadcast] viewer joined before localStream was ready:', viewerId);
    return;
  }

  console.log('[broadcast] new viewer:', viewerId);
  const pc = new RTCPeerConnection(rtcConfig);
  peers.set(viewerId, pc);

  for (const track of localStream.getTracks()) {
    pc.addTrack(track, localStream);
  }

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      socket.emit('candidate', viewerId, event.candidate);
    }
  };

  pc.onconnectionstatechange = () => {
    setStatus(`Viewer ${viewerId.slice(0, 6)}: ${pc.connectionState}`);
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
      pc.close();
      peers.delete(viewerId);
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  socket.emit('offer', viewerId, pc.localDescription);
});

socket.on('answer', async (viewerId, description) => {
  const pc = peers.get(viewerId);
  if (pc) await pc.setRemoteDescription(description);
});

socket.on('candidate', async (viewerId, candidate) => {
  const pc = peers.get(viewerId);
  if (pc) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      console.error('addIceCandidate failed:', err);
    }
  }
});

socket.on('viewer-disconnected', (viewerId) => {
  const pc = peers.get(viewerId);
  if (pc) {
    pc.close();
    peers.delete(viewerId);
  }
});
