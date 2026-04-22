const sourceCanvas = document.querySelector("#sourceCanvas");
const streamVideo = document.querySelector("#streamVideo");
const startButton = document.querySelector("#startButton");
const screenButton = document.querySelector("#screenButton");
const pipButton = document.querySelector("#pipButton");
const resetButton = document.querySelector("#resetButton");
const modeValue = document.querySelector("#modeValue");
const pathValue = document.querySelector("#pathValue");
const workerValue = document.querySelector("#workerValue");
const recorderValue = document.querySelector("#recorderValue");
const fpsValue = document.querySelector("#fpsValue");
const statusMessage = document.querySelector("#statusMessage");
const pipVideo = document.createElement("video");

const ctx = sourceCanvas.getContext("2d");

pipVideo.muted = true;
pipVideo.autoplay = true;
pipVideo.playsInline = true;
pipVideo.preload = "auto";

const state = {
  animationFrame: 0,
  fpsFrameCount: 0,
  fpsSampleTime: 0,
  sourceStream: null,
  displayStream: null,
  audioContext: null,
  audioDestination: null,
  synthBus: null,
  audioLoopId: 0,
  scaleIndex: 0,
  registration: null,
  controller: null,
  recorder: null,
  streamId: "",
  streamPath: "",
  mimeType: "",
  chunkChain: Promise.resolve(),
  firstChunkGate: null,
  starting: false,
  running: false,
  tearingDown: false,
  playbackMode: "idle",
  activeStartMode: "idle",
};

const RECORDER_CANDIDATES = [
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];
const C_MAJOR_SCALE = [261.63, 293.66, 329.63, 349.23, 392.0, 440.0, 493.88, 523.25];
const BEEP_INTERVAL_MS = 360;
const BEEP_DURATION_SECONDS = 0.22;

initialize();

function initialize() {
  startButton.addEventListener("click", () => {
    startWorkerStream().catch((error) => {
      console.error(error);
      setStatus(error.message);
    });
  });

  screenButton.addEventListener("click", () => {
    startScreenCapture().catch((error) => {
      console.error(error);
      setStatus(error.message);
    });
  });

  pipButton.addEventListener("click", () => {
    openPiP().catch((error) => {
      console.error(error);
      setStatus(`PiP failed: ${error.message}`);
    });
  });

  resetButton.addEventListener("click", () => {
    restartStream().catch((error) => {
      console.error(error);
      setStatus(`Restart failed: ${error.message}`);
    });
  });

  window.addEventListener("beforeunload", () => {
    safePostToWorker({ type: "stream-end", streamId: state.streamId });
  });

  updateControls();
  setMetric(modeValue, "idle");
  setMetric(pathValue, "pending");
  setMetric(workerValue, "not registered");
  setMetric(recorderValue, pickRecorderMimeType() ? "ready" : "unsupported");
  setMetric(fpsValue, "warming");
  setStatus("Canvas animation is already running. Start the recorder when you want the video element to attach.");
  renderFrame(0);

  if (new URLSearchParams(window.location.search).get("autostart") === "1") {
    startWorkerStream().catch((error) => {
      console.error(error);
      setStatus(error.message);
    });
  }
}

function updateControls() {
  const disableLaunch = state.starting || state.running;
  startButton.disabled = disableLaunch;
  screenButton.disabled = disableLaunch;
  pipButton.disabled = !state.running;
  resetButton.disabled = !state.running;
}

function setMetric(node, value) {
  node.textContent = value;
}

function setStatus(message) {
  statusMessage.textContent = message;
}

function describeError(error, fallback = "Unknown error.") {
  if (error && typeof error.message === "string" && error.message) {
    return error.message;
  }

  return fallback;
}

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });

  return { promise, resolve, reject };
}

function pickRecorderMimeType() {
  if (!("MediaRecorder" in window)) {
    return "";
  }

  return (
    RECORDER_CANDIDATES.find((candidate) => MediaRecorder.isTypeSupported(candidate)) ||
    ""
  );
}

async function createSourceStream() {
  if (typeof sourceCanvas.captureStream !== "function") {
    throw new Error("This browser cannot capture a MediaStream from canvas.");
  }

  if (state.sourceStream) {
    return state.sourceStream;
  }

  const canvasStream = sourceCanvas.captureStream(30);
  const audioTrack = await ensureSynthAudioTrack();

  state.sourceStream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    audioTrack,
  ]);

  return state.sourceStream;
}

function isScreenCaptureSupported() {
  return (
    "mediaDevices" in navigator &&
    typeof navigator.mediaDevices.getDisplayMedia === "function"
  );
}

async function ensureServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    throw new Error("This browser does not support service workers.");
  }

  if (location.protocol !== "http:" && location.protocol !== "https:") {
    throw new Error("Service workers need http://localhost or https://.");
  }

  state.registration = await navigator.serviceWorker.register("./sw.js");
  await navigator.serviceWorker.ready;

  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      const timeoutId = window.setTimeout(resolve, 1600);
      navigator.serviceWorker.addEventListener(
        "controllerchange",
        () => {
          window.clearTimeout(timeoutId);
          resolve();
        },
        { once: true },
      );
    });
  }

  state.controller =
    navigator.serviceWorker.controller ||
    state.registration.active ||
    state.registration.waiting;

  if (!navigator.serviceWorker.controller) {
    throw new Error("The service worker is installed, but this page is not controlled yet.");
  }

  setMetric(workerValue, "active + controlling");
  return state.controller;
}

function postToWorker(message, transfer = []) {
  if (!state.controller) {
    throw new Error("No active service worker controller.");
  }

  state.controller.postMessage(message, transfer);
}

function safePostToWorker(message, transfer = []) {
  if (!state.controller || !message.streamId) {
    return;
  }

  state.controller.postMessage(message, transfer);
}

async function startWorkerStream() {
  if (state.starting || state.running) {
    return;
  }

  state.starting = true;
  state.activeStartMode = "worker";
  updateControls();
  setStatus("Preparing the canvas capture stream.");

  try {
    await createSourceStream();
    state.mimeType = pickRecorderMimeType();

    if (!state.mimeType) {
      throw new Error("This browser can capture the canvas, but it cannot encode a WebM stream with MediaRecorder.");
    }

    setMetric(recorderValue, state.mimeType);
    setStatus("Registering the service worker route for the generated video.");
    await ensureServiceWorker();

    state.streamId = `live-${crypto.randomUUID()}`;
    state.streamPath = new URL(`./generated/live.webm?stream=${state.streamId}`, location.href).toString();
    state.playbackMode = "service-worker path";
    state.firstChunkGate = deferred();

    setMetric(pathValue, compactPath(state.streamPath));
    setMetric(modeValue, "warming worker stream");

    postToWorker({
      type: "stream-reset",
      streamId: state.streamId,
      mimeType: state.mimeType,
    });

    state.recorder = new MediaRecorder(state.sourceStream, {
      mimeType: state.mimeType,
      videoBitsPerSecond: 3_000_000,
    });

    state.recorder.addEventListener("dataavailable", handleRecorderChunk);
    state.recorder.addEventListener("error", (event) => {
      console.error(event.error);
      setStatus(`Recorder error: ${event.error?.message || "unknown error"}`);
    });

    state.recorder.start(250);
    setMetric(recorderValue, `${state.mimeType} + synth audio / 250ms chunks`);
    setStatus("Encoding the first chunk before attaching the video element to the worker URL.");

    await withTimeout(state.firstChunkGate.promise, 3200, "The first encoded chunk never arrived.");
    await attachVideoToWorkerPath();

    state.running = true;
    setMetric(modeValue, state.playbackMode);
    setStatus("The video element is live. Open Picture-in-Picture to float it above the desktop.");
  } catch (error) {
    console.warn("Falling back to direct MediaStream:", error);
    await fallbackToDirectStream(error);
  } finally {
    state.starting = false;
    updateControls();
  }
}

async function startScreenCapture() {
  if (state.starting || state.running) {
    return;
  }

  if (!isScreenCaptureSupported()) {
    throw new Error("This browser does not expose navigator.mediaDevices.getDisplayMedia().");
  }

  if (!window.isSecureContext) {
    throw new Error("Screen capture requires a secure context such as http://localhost or https://.");
  }

  state.starting = true;
  state.activeStartMode = "screen";
  updateControls();

  setMetric(modeValue, "screen picker");
  setMetric(pathValue, "pick This Tab");
  setMetric(workerValue, "not in use");
  setMetric(recorderValue, "screen capture api");
  setStatus("Choose This Tab in the browser picker for a clean capture of the Source Canvas.");

  try {
    const displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: 30, max: 60 },
      },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: "include",
      surfaceSwitching: "include",
      systemAudio: "exclude",
    });

    const [track] = displayStream.getVideoTracks();

    if (!track) {
      throw new Error("Screen capture returned no video track.");
    }

    track.addEventListener("ended", handleDisplayCaptureEnded, { once: true });
    state.displayStream = displayStream;

    const result = await configureDisplayCaptureTrack(track);

    state.playbackMode = result.modeLabel;
    setMetric(modeValue, result.modeLabel);
    setMetric(pathValue, result.pathLabel);
    setMetric(recorderValue, result.recorderLabel);

    await attachMediaStream(displayStream);

    state.running = true;
    setStatus(result.statusMessage);
  } catch (error) {
    await teardownStream();
    throw error;
  } finally {
    state.starting = false;
    updateControls();
  }
}

async function attachVideoToWorkerPath() {
  await Promise.all([
    attachUrlToVideoElement(streamVideo, state.streamPath),
    attachUrlToVideoElement(pipVideo, state.streamPath),
  ]);

  state.playbackMode = "service-worker path";
}

async function attachMediaStream(stream) {
  await Promise.all([
    attachStreamToVideoElement(streamVideo, stream),
    attachStreamToVideoElement(pipVideo, stream),
  ]);
}

async function fallbackToDirectStream(reason) {
  await createSourceStream();

  if (state.recorder && state.recorder.state !== "inactive") {
    state.recorder.stop();
  }

  safePostToWorker({ type: "stream-end", streamId: state.streamId });

  state.playbackMode = "direct MediaStream fallback";
  setMetric(modeValue, state.playbackMode);
  setMetric(pathValue, "canvas.captureStream() + web audio");
  setMetric(workerValue, "worker route bypassed");
  setMetric(recorderValue, "bypassed + synth audio");

  await attachMediaStream(state.sourceStream);

  state.running = true;
  setStatus(
    `The service-worker path was not accepted by this browser (${reason.message}). The demo switched to the direct canvas MediaStream and kept the C-major beep track live so PiP still works.`,
  );
}

async function restartStream() {
  if (state.starting) {
    return;
  }

  const restartMode = state.activeStartMode;
  setStatus("Stopping the current video binding and rebuilding the stream.");
  await teardownStream();
  updateControls();

  if (restartMode === "screen") {
    await startScreenCapture();
    return;
  }

  await startWorkerStream();
}

async function teardownStream() {
  state.tearingDown = true;

  try {
    safePostToWorker({ type: "stream-end", streamId: state.streamId });

    if (state.recorder) {
      state.recorder.removeEventListener("dataavailable", handleRecorderChunk);
      if (state.recorder.state !== "inactive") {
        state.recorder.stop();
      }
    }

    stopStream(state.displayStream);
    stopStream(state.sourceStream);
    await stopSynthAudio();

    resetVideoElement(streamVideo);
    resetVideoElement(pipVideo);

    state.sourceStream = null;
    state.displayStream = null;
    state.recorder = null;
    state.streamId = "";
    state.streamPath = "";
    state.mimeType = "";
    state.chunkChain = Promise.resolve();
    state.firstChunkGate = null;
    state.running = false;
    state.playbackMode = "idle";
    state.activeStartMode = "idle";

    setMetric(modeValue, "idle");
    setMetric(pathValue, "pending");
    setMetric(workerValue, state.controller ? "standby" : "not registered");
    setMetric(recorderValue, pickRecorderMimeType() ? "ready" : "unsupported");
  } finally {
    state.tearingDown = false;
  }
}

async function handleRecorderChunk(event) {
  if (!event.data || event.data.size === 0 || !state.streamId) {
    return;
  }

  state.chunkChain = state.chunkChain
    .then(async () => {
      const chunk = await event.data.arrayBuffer();

      postToWorker(
        {
          type: "stream-chunk",
          streamId: state.streamId,
          mimeType: state.mimeType,
          chunk,
        },
        [chunk],
      );

      if (state.firstChunkGate) {
        state.firstChunkGate.resolve();
        state.firstChunkGate = null;
      }
    })
    .catch((error) => {
      console.error("Chunk pipeline failed:", error);
      if (state.firstChunkGate) {
        state.firstChunkGate.reject(error);
        state.firstChunkGate = null;
      }
    });
}

async function ensureSynthAudioTrack() {
  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;

  if (!AudioContextCtor) {
    throw new Error("This browser does not support the Web Audio API needed for the beep track.");
  }

  if (!state.audioContext) {
    const audioContext = new AudioContextCtor();
    const audioDestination = audioContext.createMediaStreamDestination();
    const synthBus = audioContext.createGain();
    const streamGain = audioContext.createGain();

    synthBus.gain.value = 1;
    streamGain.gain.value = 0.9;

    synthBus.connect(streamGain);
    streamGain.connect(audioDestination);

    state.audioContext = audioContext;
    state.audioDestination = audioDestination;
    state.synthBus = synthBus;
    state.scaleIndex = 0;
    startScaleLoop();
  }

  if (state.audioContext.state === "suspended") {
    try {
      await state.audioContext.resume();
    } catch (error) {
      console.warn("AudioContext resume was blocked:", error);
    }
  }

  const [audioTrack] = state.audioDestination.stream.getAudioTracks();

  if (!audioTrack) {
    throw new Error("The generated beep track did not produce an audio stream.");
  }

  return audioTrack;
}

function startScaleLoop() {
  if (state.audioLoopId) {
    return;
  }

  const tick = () => {
    if (!state.audioContext || state.audioContext.state === "closed") {
      state.audioLoopId = 0;
      return;
    }

    playScaleBeep();
    state.audioLoopId = window.setTimeout(tick, BEEP_INTERVAL_MS);
  };

  tick();
}

function playScaleBeep() {
  if (!state.audioContext || !state.synthBus) {
    return;
  }

  const now = state.audioContext.currentTime + 0.01;
  const note = C_MAJOR_SCALE[state.scaleIndex % C_MAJOR_SCALE.length];
  const oscillator = state.audioContext.createOscillator();
  const noteGain = state.audioContext.createGain();

  oscillator.type = "sine";
  oscillator.frequency.setValueAtTime(note, now);

  noteGain.gain.setValueAtTime(0.0001, now);
  noteGain.gain.exponentialRampToValueAtTime(0.18, now + 0.02);
  noteGain.gain.exponentialRampToValueAtTime(0.0001, now + BEEP_DURATION_SECONDS);

  oscillator.connect(noteGain);
  noteGain.connect(state.synthBus);

  oscillator.start(now);
  oscillator.stop(now + BEEP_DURATION_SECONDS + 0.03);
  oscillator.addEventListener("ended", () => {
    oscillator.disconnect();
    noteGain.disconnect();
  });

  state.scaleIndex += 1;
}

async function stopSynthAudio() {
  if (state.audioLoopId) {
    window.clearTimeout(state.audioLoopId);
    state.audioLoopId = 0;
  }

  if (state.audioContext) {
    const context = state.audioContext;
    state.audioContext = null;
    state.audioDestination = null;
    state.synthBus = null;
    state.scaleIndex = 0;

    try {
      await context.close();
    } catch (error) {
      console.warn("AudioContext close failed:", error);
    }
  }
}

async function openPiP() {
  if (!document.pictureInPictureEnabled) {
    throw new Error("Picture-in-Picture is not available in this browser.");
  }

  if (pipVideo.readyState < 2 && !pipVideo.srcObject) {
    throw new Error("The PiP source video is not ready yet.");
  }

  await pipVideo.play();
  await pipVideo.requestPictureInPicture();
  setStatus(
    "Picture-in-Picture window opened from a detached backing video, so scrolling the preview offscreen should no longer interrupt playback.",
  );
}

function stopStream(stream) {
  if (!stream) {
    return;
  }

  for (const track of stream.getTracks()) {
    track.stop();
  }
}

async function attachStreamToVideoElement(video, stream) {
  video.pause();
  video.removeAttribute("src");
  video.srcObject = stream;
  await video.play();
}

async function attachUrlToVideoElement(video, url) {
  video.pause();
  video.srcObject = null;
  video.src = url;
  video.load();
  await video.play();
  await waitForVideoReadiness(video, 4500);
}

function resetVideoElement(video) {
  video.pause();
  video.srcObject = null;
  video.removeAttribute("src");
  video.load();
}

async function configureDisplayCaptureTrack(track) {
  const failures = [];

  if (canUseElementCapture(track)) {
    try {
      const restrictionTarget = await RestrictionTarget.fromElement(sourceCanvas);
      await track.restrictTo(restrictionTarget);

      return {
        modeLabel: "screen capture + element capture",
        pathLabel: "getDisplayMedia() -> restrictTo(sourceCanvas)",
        recorderLabel: "screen capture api",
        statusMessage:
          "The browser is self-capturing this tab and restricting the feed to the Source Canvas. Open PiP to float the isolated canvas.",
      };
    } catch (error) {
      failures.push(`Element Capture missed: ${describeError(error)}`);
    }
  }

  if (canUseRegionCapture(track)) {
    try {
      const cropTarget = await CropTarget.fromElement(sourceCanvas);
      await track.cropTo(cropTarget);

      return {
        modeLabel: "screen capture + region crop",
        pathLabel: "getDisplayMedia() -> cropTo(sourceCanvas)",
        recorderLabel: "screen capture api",
        statusMessage:
          "The browser is self-capturing this tab and cropping the feed to the Source Canvas. Open PiP to float the cropped canvas.",
      };
    } catch (error) {
      failures.push(`Region Capture missed: ${describeError(error)}`);
    }
  }

  const prefix = failures.length > 0 ? `${failures.join(" ")} ` : "";

  return {
    modeLabel: "screen capture + raw surface",
    pathLabel: "getDisplayMedia() raw shared surface",
    recorderLabel: "screen capture api",
    statusMessage:
      `${prefix}The browser could not isolate the Source Canvas, so the raw shared surface is streaming instead. ` +
      "If you do not see just the canvas, rerun this mode and choose This Tab in a Chromium browser with Element or Region Capture support.",
  };
}

function canUseElementCapture(track) {
  return (
    "RestrictionTarget" in window &&
    typeof RestrictionTarget.fromElement === "function" &&
    typeof track.restrictTo === "function"
  );
}

function canUseRegionCapture(track) {
  return (
    "CropTarget" in window &&
    typeof CropTarget.fromElement === "function" &&
    typeof track.cropTo === "function"
  );
}

function handleDisplayCaptureEnded() {
  if (state.tearingDown || state.activeStartMode !== "screen" || !state.running) {
    return;
  }

  teardownStream()
    .then(() => {
      setStatus("The shared tab or window stopped. Start Screen Capture Canvas again to reopen the floating feed.");
      updateControls();
    })
    .catch((error) => {
      console.error(error);
    });
}

function waitForVideoReadiness(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      cleanup();
      reject(new Error("timed out"));
    }, timeoutMs);

    function cleanup() {
      window.clearTimeout(timeoutId);
      for (const eventName of ["loadeddata", "canplay", "playing", "error"]) {
        target.removeEventListener(eventName, onEvent);
      }
    }

    function onEvent(event) {
      cleanup();
      if (event.type === "error") {
        reject(new Error(event.type));
      } else {
        resolve(event.type);
      }
    }

    for (const eventName of ["loadeddata", "canplay", "playing", "error"]) {
      target.addEventListener(eventName, onEvent, { once: true });
    }
  });
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);

    promise
      .then((value) => {
        window.clearTimeout(timeoutId);
        resolve(value);
      })
      .catch((error) => {
        window.clearTimeout(timeoutId);
        reject(error);
      });
  });
}

function compactPath(urlString) {
  const url = new URL(urlString);
  return `${url.pathname}${url.search}`;
}

function renderFrame(timestamp) {
  const t = timestamp * 0.001;
  const { width, height } = sourceCanvas;

  ctx.clearRect(0, 0, width, height);

  const background = ctx.createLinearGradient(0, 0, width, height);
  background.addColorStop(0, "#070b12");
  background.addColorStop(0.55, "#121c2a");
  background.addColorStop(1, "#0a0f17");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);

  drawGlow(t, width, height);
  drawGrid(t, width, height);
  drawScanner(t, width, height);
  drawWaveBars(t, width, height);
  drawLabels(t, width, height);
  drawScanlines(width, height);

  state.fpsFrameCount += 1;

  if (!state.fpsSampleTime) {
    state.fpsSampleTime = timestamp;
  } else if (timestamp - state.fpsSampleTime > 600) {
    const fps = (state.fpsFrameCount * 1000) / (timestamp - state.fpsSampleTime);
    setMetric(fpsValue, `${fps.toFixed(1)} fps`);
    state.fpsFrameCount = 0;
    state.fpsSampleTime = timestamp;
  }

  state.animationFrame = requestAnimationFrame(renderFrame);
}

function drawGlow(t, width, height) {
  const orbA = {
    x: width * (0.23 + Math.sin(t * 0.8) * 0.07),
    y: height * (0.34 + Math.cos(t * 0.55) * 0.04),
    r: width * 0.22,
    color: "rgba(255, 146, 76, 0.42)",
  };

  const orbB = {
    x: width * (0.7 + Math.cos(t * 0.65) * 0.09),
    y: height * (0.35 + Math.sin(t * 0.45) * 0.05),
    r: width * 0.18,
    color: "rgba(107, 211, 255, 0.36)",
  };

  for (const orb of [orbA, orbB]) {
    const gradient = ctx.createRadialGradient(orb.x, orb.y, 0, orb.x, orb.y, orb.r);
    gradient.addColorStop(0, orb.color);
    gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
  }
}

function drawGrid(t, width, height) {
  ctx.save();
  ctx.translate(width / 2, height * 0.62);
  ctx.strokeStyle = "rgba(171, 194, 224, 0.17)";
  ctx.lineWidth = 1;

  for (let i = -11; i <= 11; i += 1) {
    ctx.beginPath();
    ctx.moveTo(i * 48, -200);
    ctx.lineTo(i * 78, 180);
    ctx.stroke();
  }

  for (let row = 0; row < 8; row += 1) {
    const y = row * 32;
    const spread = 480 + row * 55;
    ctx.beginPath();
    ctx.moveTo(-spread, y);
    ctx.lineTo(spread, y);
    ctx.stroke();
  }

  ctx.restore();

  ctx.save();
  ctx.translate(width * 0.5, height * 0.48);
  ctx.rotate(t * 0.12);
  ctx.strokeStyle = "rgba(255, 240, 220, 0.22)";
  ctx.lineWidth = 2;

  for (let ring = 1; ring <= 3; ring += 1) {
    ctx.beginPath();
    ctx.arc(0, 0, 55 * ring, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.moveTo(-190, 0);
  ctx.lineTo(190, 0);
  ctx.moveTo(0, -190);
  ctx.lineTo(0, 190);
  ctx.stroke();
  ctx.restore();
}

function drawScanner(t, width, height) {
  ctx.save();
  ctx.strokeStyle = "rgba(206, 249, 125, 0.85)";
  ctx.lineWidth = 2.5;
  ctx.shadowBlur = 18;
  ctx.shadowColor = "rgba(206, 249, 125, 0.55)";
  ctx.beginPath();
  ctx.moveTo(0, height * (0.18 + ((Math.sin(t * 1.4) + 1) / 2) * 0.5));
  ctx.lineTo(width, height * (0.18 + ((Math.sin(t * 1.4) + 1) / 2) * 0.5));
  ctx.stroke();
  ctx.restore();
}

function drawWaveBars(t, width, height) {
  const bandY = height * 0.84;
  const columns = 28;
  const gap = 10;
  const barWidth = (width - gap * (columns - 1) - 72) / columns;

  for (let i = 0; i < columns; i += 1) {
    const x = 36 + i * (barWidth + gap);
    const magnitude =
      24 +
      ((Math.sin(t * 2 + i * 0.55) + 1) / 2) * 88 +
      ((Math.cos(t * 1.3 + i * 0.15) + 1) / 2) * 24;
    const gradient = ctx.createLinearGradient(x, bandY - magnitude, x, bandY);
    gradient.addColorStop(0, "rgba(115, 214, 255, 0.92)");
    gradient.addColorStop(1, "rgba(255, 143, 67, 0.4)");
    ctx.fillStyle = gradient;
    ctx.fillRect(x, bandY - magnitude, barWidth, magnitude);
  }
}

function drawLabels(t, width, height) {
  ctx.save();
  ctx.fillStyle = "#f5ebdd";
  ctx.font = "600 28px Chakra Petch";
  ctx.fillText("PIP // GENERATIVE FEED", 34, 48);

  ctx.fillStyle = "rgba(243, 232, 216, 0.84)";
  ctx.font = "500 16px Chakra Petch";
  ctx.fillText("SERVICE WORKER VIDEO PIPELINE", 36, 74);

  ctx.fillStyle = "#cef97d";
  ctx.font = "500 18px Chakra Petch";
  ctx.fillText(`FRAME ${String(Math.floor(t * 60)).padStart(6, "0")}`, width - 240, 48);

  ctx.fillStyle = "rgba(255, 255, 255, 0.78)";
  ctx.fillText(new Date().toLocaleTimeString(), width - 172, 74);

  const pulse = 0.52 + ((Math.sin(t * 3.5) + 1) / 2) * 0.48;
  ctx.fillStyle = `rgba(255, 143, 67, ${pulse})`;
  ctx.beginPath();
  ctx.arc(width - 42, height - 44, 10, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
  ctx.lineWidth = 1;
  ctx.strokeRect(24, 24, width - 48, height - 48);
  ctx.restore();
}

function drawScanlines(width, height) {
  ctx.save();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.028)";
  ctx.lineWidth = 1;

  for (let y = 0; y < height; y += 4) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  ctx.restore();
}
