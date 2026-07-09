// Server-side WebRTC broadcaster.
// Decodes video.mp4 (and any audio) with the bundled ffmpeg binary into raw
// frames/samples and feeds them into node-webrtc's RTCVideoSource /
// RTCAudioSource. Each viewer gets its own track cloned from those sources.

const { spawn, execFileSync } = require('child_process');
const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;
const { nonstandard } = require('@roamhq/wrtc');

const { RTCVideoSource, RTCAudioSource } = nonstandard;

// Probe the input file to see whether it actually contains an audio stream.
// ffmpeg writes the input metadata to stderr; if any line declares "Audio:"
// we have audio.
function hasAudioStream(videoPath) {
  try {
    execFileSync(ffmpegPath, ['-hide_banner', '-i', videoPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // ffmpeg exits non-zero because no output file was given — that's fine,
    // we only want the stderr metadata.
    const info = (err.stderr || Buffer.alloc(0)).toString();
    return /Stream #\d+:\d+.*: Audio:/.test(info);
  }
  return false;
}

// Fixed output format. Anything coming in gets scaled/resampled to this.
const WIDTH = 640;
const HEIGHT = 360;
const FPS = 30;
const VIDEO_FRAME_BYTES = (WIDTH * HEIGHT * 3) / 2; // yuv420p = 1.5 bytes/pixel

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const AUDIO_FRAME_MS = 10; // node-webrtc requires 10 ms PCM frames
const AUDIO_SAMPLES_PER_FRAME = (SAMPLE_RATE * AUDIO_FRAME_MS) / 1000; // 480
const AUDIO_FRAME_BYTES = AUDIO_SAMPLES_PER_FRAME * CHANNELS * 2; // s16le

function startBroadcaster(videoPath, { loop = true, logFfmpeg = false } = {}) {
  const videoSource = new RTCVideoSource();
  const hasAudio = hasAudioStream(videoPath);
  const audioSource = hasAudio ? new RTCAudioSource() : null;
  console.log(
    `[broadcaster] ${videoPath} — video:yes audio:${hasAudio ? 'yes' : 'no'}`,
  );

  // ----- Video pipeline -----------------------------------------------------
  const videoArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-re',                              // pace input at native frame rate
    ...(loop ? ['-stream_loop', '-1'] : []),
    '-i', videoPath,
    '-an',                              // no audio on this pipe
    '-f', 'rawvideo',
    '-pix_fmt', 'yuv420p',
    '-s', `${WIDTH}x${HEIGHT}`,
    '-r', String(FPS),
    'pipe:1',
  ];

  const videoFf = spawn(ffmpegPath, videoArgs, {
    stdio: ['ignore', 'pipe', logFfmpeg ? 'inherit' : 'pipe'],
  });
  if (!logFfmpeg) videoFf.stderr.on('data', () => {}); // drain
  videoFf.on('exit', (code, signal) => {
    console.log(`[ffmpeg:video] exited code=${code} signal=${signal}`);
  });

  let vBuf = Buffer.alloc(0);
  videoFf.stdout.on('data', (chunk) => {
    vBuf = vBuf.length === 0 ? chunk : Buffer.concat([vBuf, chunk]);
    while (vBuf.length >= VIDEO_FRAME_BYTES) {
      const frame = vBuf.subarray(0, VIDEO_FRAME_BYTES);
      vBuf = vBuf.subarray(VIDEO_FRAME_BYTES);
      try {
        videoSource.onFrame({
          width: WIDTH,
          height: HEIGHT,
          data: new Uint8ClampedArray(
            frame.buffer,
            frame.byteOffset,
            frame.byteLength,
          ),
        });
      } catch (err) {
        console.error('[video] onFrame error:', err.message);
      }
    }
  });

  // ----- Audio pipeline -----------------------------------------------------
  let audioFf = null;
  if (hasAudio) {
    const audioArgs = [
      '-hide_banner',
      '-loglevel', 'error',
      '-re',
      ...(loop ? ['-stream_loop', '-1'] : []),
      '-i', videoPath,
      '-vn',
      '-f', 's16le',
      '-acodec', 'pcm_s16le',
      '-ar', String(SAMPLE_RATE),
      '-ac', String(CHANNELS),
      'pipe:1',
    ];

    audioFf = spawn(ffmpegPath, audioArgs, {
      stdio: ['ignore', 'pipe', logFfmpeg ? 'inherit' : 'pipe'],
    });
    if (!logFfmpeg) audioFf.stderr.on('data', () => {});
    audioFf.on('exit', (code, signal) => {
      console.log(`[ffmpeg:audio] exited code=${code} signal=${signal}`);
    });

    let aBuf = Buffer.alloc(0);
    audioFf.stdout.on('data', (chunk) => {
      aBuf = aBuf.length === 0 ? chunk : Buffer.concat([aBuf, chunk]);
      while (aBuf.length >= AUDIO_FRAME_BYTES) {
        const frame = aBuf.subarray(0, AUDIO_FRAME_BYTES);
        aBuf = aBuf.subarray(AUDIO_FRAME_BYTES);
        try {
          audioSource.onData({
            samples: new Int16Array(
              frame.buffer.slice(
                frame.byteOffset,
                frame.byteOffset + frame.byteLength,
              ),
            ),
            sampleRate: SAMPLE_RATE,
            bitsPerSample: 16,
            channelCount: CHANNELS,
            numberOfFrames: AUDIO_SAMPLES_PER_FRAME,
          });
        } catch (err) {
          console.error('[audio] onData error:', err.message);
        }
      }
    });
  }

  function stop() {
    try { videoFf.kill('SIGKILL'); } catch {}
    if (audioFf) { try { audioFf.kill('SIGKILL'); } catch {} }
  }

  return { videoSource, audioSource, stop };
}

module.exports = { startBroadcaster, WIDTH, HEIGHT, FPS };
