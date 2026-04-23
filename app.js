const sourceCanvas = document.querySelector("#sourceCanvas");
const streamVideo = document.querySelector("#streamVideo");
const workerBadge = document.querySelector("#workerBadge");
const workerFeedStatus = document.querySelector("#workerFeedStatus");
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
pipVideo.setAttribute("playsinline", "");
pipVideo.setAttribute("webkit-playsinline", "");
pipVideo.setAttribute("aria-hidden", "true");
pipVideo.preload = "auto";
Object.assign(pipVideo.style, {
  position: "fixed",
  right: "0.5rem",
  bottom: "0.5rem",
  width: "2px",
  height: "2px",
  opacity: "0.01",
  pointerEvents: "none",
  background: "transparent",
});
const coarsePointerQuery =
  typeof window.matchMedia === "function" ? window.matchMedia("(pointer: coarse)") : null;
const hoverNoneQuery =
  typeof window.matchMedia === "function" ? window.matchMedia("(hover: none)") : null;

const state = {
  animationFrame: 0,
  fpsFrameCount: 0,
  fpsSampleTime: 0,
  sourceStream: null,
  rendererWorker: null,
  rendererReady: null,
  workerReady: false,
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
  renderSource: "page",
};

const RECORDER_CANDIDATES = [
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];
const SERVICE_WORKER_RELOAD_KEY = "pipfun-sw-reload";

initialize();

function initialize() {
  if (!pipVideo.isConnected) {
    document.body.appendChild(pipVideo);
  }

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
  setWorkerFeedState("warming", "booting");
  setStatus("Canvas animation is already running. The worker feed will attach automatically.");
  renderFrame(0);
  window.requestAnimationFrame(() => {
    startWorkerStream().catch((error) => {
      console.error(error);
      setWorkerFeedState("error", "error");
      setStatus(error.message);
    });
  });
}

function updateControls() {
  pipButton.disabled = !state.running;
  resetButton.disabled = state.starting;
  resetButton.textContent = state.running ? "Rebuild Stream" : "Start Feed";
}

function prefersDirectMobileStream() {
  return (
    Boolean(coarsePointerQuery?.matches) ||
    Boolean(hoverNoneQuery?.matches) ||
    navigator.maxTouchPoints > 0 ||
    getViewportWidth() <= 900
  );
}

function getViewportWidth() {
  return window.visualViewport?.width || window.innerWidth || document.documentElement.clientWidth;
}

function setMetric(node, value) {
  node.textContent = value;
}

function setWorkerFeedState(feedState, label) {
  workerBadge.dataset.state = feedState;
  workerFeedStatus.textContent = label;
}

function setStatus(message) {
  statusMessage.textContent = message;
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
  state.sourceStream = new MediaStream([...canvasStream.getVideoTracks()]);

  return state.sourceStream;
}

async function createWorkerSourceStream() {
  await ensureRendererWorker();
  return createSourceStream();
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
    if (!sessionStorage.getItem(SERVICE_WORKER_RELOAD_KEY)) {
      sessionStorage.setItem(SERVICE_WORKER_RELOAD_KEY, "1");
      setMetric(workerValue, "arming control");
      setWorkerFeedState("warming", "arming");
      setStatus("The service worker was just installed. Reloading once so the live worker feed can bind to the generated video path.");
      window.location.reload();
      return new Promise(() => {});
    }

    throw new Error("The service worker is installed, but this page is not controlled yet.");
  }

  sessionStorage.removeItem(SERVICE_WORKER_RELOAD_KEY);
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
  state.renderSource = "worker";
  setWorkerFeedState("warming", "arming");
  updateControls();
  setStatus("Preparing the renderer worker and capture stream.");

  try {
    await createWorkerSourceStream();

    if (prefersDirectMobileStream()) {
      await useDirectStreamMode({
        modeLabel: "direct mobile stream",
        badgeLabel: "mobile direct",
        statusMessage:
          "Mobile uses the direct canvas MediaStream path so playback and Picture-in-Picture stay reliable.",
      });
      return;
    }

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
    setMetric(recorderValue, `${state.mimeType} / 250ms chunks`);
    setStatus("Encoding the first chunk before attaching the video element to the worker URL.");

    await withTimeout(state.firstChunkGate.promise, 3200, "The first encoded chunk never arrived.");
    await attachVideoToWorkerPath();

    state.running = true;
    setMetric(modeValue, state.playbackMode);
    setWorkerFeedState("live", "live");
    setStatus("The video element is live. Frames are being rendered in the dedicated worker and served through the fake video URL.");
  } catch (error) {
    console.warn("Falling back to direct MediaStream:", error);
    await fallbackToDirectStream(error);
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
  await useDirectStreamMode({
    modeLabel: "direct MediaStream fallback",
    badgeLabel: "direct fallback",
    statusMessage:
      `The service-worker path was not accepted by this browser (${reason.message}). The demo switched to the direct canvas MediaStream so PiP still works.`,
  });
}

async function useDirectStreamMode({
  modeLabel,
  badgeLabel,
  statusMessage,
}) {
  if (state.recorder && state.recorder.state !== "inactive") {
    state.recorder.stop();
  }

  safePostToWorker({ type: "stream-end", streamId: state.streamId });

  if (!state.sourceStream) {
    if (!state.workerReady) {
      state.renderSource = "page";
      await stopRendererWorker();
    }

    await createSourceStream();
  }

  state.playbackMode = modeLabel;
  setMetric(modeValue, state.playbackMode);
  setMetric(pathValue, "canvas.captureStream()");
  setMetric(workerValue, state.workerReady ? "active + direct capture" : "worker route bypassed");
  setMetric(recorderValue, "bypassed");
  setWorkerFeedState("fallback", badgeLabel);

  await attachMediaStream(state.sourceStream);

  state.running = true;
  setStatus(statusMessage);
}

async function restartStream() {
  if (state.starting) {
    return;
  }

  setStatus("Stopping the current video binding and rebuilding the stream.");
  await teardownStream();
  updateControls();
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

    stopStream(state.sourceStream);
    await stopRendererWorker();

    resetVideoElement(streamVideo);
    resetVideoElement(pipVideo);

    state.sourceStream = null;
    state.recorder = null;
    state.streamId = "";
    state.streamPath = "";
    state.mimeType = "";
    state.chunkChain = Promise.resolve();
    state.firstChunkGate = null;
    state.running = false;
    state.playbackMode = "idle";
    state.renderSource = "page";

    setMetric(modeValue, "idle");
    setMetric(pathValue, "pending");
    setMetric(workerValue, state.controller ? "standby" : "not registered");
    setMetric(recorderValue, pickRecorderMimeType() ? "ready" : "unsupported");
    setWorkerFeedState("idle", "offline");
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

async function ensureRendererWorker() {
  if (state.workerReady) {
    return;
  }

  const ready = deferred();
  const worker = new Worker(new URL("./renderer-worker.js", import.meta.url), {
    type: "module",
  });

  state.rendererWorker = worker;
  state.rendererReady = ready;

  worker.addEventListener("message", handleRendererWorkerMessage);
  worker.addEventListener("error", handleRendererWorkerError);
  worker.postMessage({
    type: "start",
    width: sourceCanvas.width,
    height: sourceCanvas.height,
    frameRate: 30,
    previewEvery: 1,
  });

  await withTimeout(ready.promise, 4000, "Renderer worker did not start rendering.");
}

function handleRendererWorkerMessage(event) {
  const data = event.data || {};

  if (data.type === "renderer-ready") {
    state.workerReady = true;
    if (state.rendererReady) {
      state.rendererReady.resolve();
      state.rendererReady = null;
    }
    return;
  }

  if (data.type === "preview-frame") {
    renderWorkerPreviewFrame(data.bitmap);
    return;
  }

  if (data.type === "error") {
    const error = new Error(data.message || "Renderer worker failed.");
    if (state.rendererReady) {
      state.rendererReady.reject(error);
      state.rendererReady = null;
      return;
    }

    console.error(error);
    setWorkerFeedState("error", "error");
    setStatus(`Renderer worker error: ${error.message}`);
  }
}

function handleRendererWorkerError(event) {
  const error = new Error(event.message || "Renderer worker crashed.");

  if (state.rendererReady) {
    state.rendererReady.reject(error);
    state.rendererReady = null;
    return;
  }

  console.error(error);
  setWorkerFeedState("error", "error");
  setStatus(`Renderer worker error: ${error.message}`);
}

function renderWorkerPreviewFrame(bitmap) {
  if (!bitmap) {
    return;
  }

  try {
    if (state.renderSource === "worker") {
      ctx.clearRect(0, 0, sourceCanvas.width, sourceCanvas.height);
      ctx.drawImage(bitmap, 0, 0, sourceCanvas.width, sourceCanvas.height);
      noteRenderedFrame(performance.now());
    }
  } finally {
    if (typeof bitmap.close === "function") {
      bitmap.close();
    }
  }
}

async function stopRendererWorker() {
  if (state.rendererWorker) {
    state.rendererWorker.removeEventListener("message", handleRendererWorkerMessage);
    state.rendererWorker.removeEventListener("error", handleRendererWorkerError);
    state.rendererWorker.terminate();
    state.rendererWorker = null;
  }

  if (state.rendererReady) {
    state.rendererReady.reject(new Error("Renderer worker stopped."));
    state.rendererReady = null;
  }

  state.workerReady = false;
}

async function openPiP() {
  const target = getPictureInPictureTarget();
  const supportsStandardPiP =
    Boolean(document.pictureInPictureEnabled) &&
    typeof target.requestPictureInPicture === "function";
  const supportsWebKitPiP = canUseWebKitPiP(target);

  if (!supportsStandardPiP && !supportsWebKitPiP) {
    throw new Error("Picture-in-Picture is not available in this browser.");
  }

  if (target.readyState < 2 && !target.srcObject) {
    throw new Error("The PiP source video is not ready yet.");
  }

  await target.play();

  if (supportsStandardPiP) {
    await target.requestPictureInPicture();
  } else {
    target.webkitSetPresentationMode("picture-in-picture");
  }

  setStatus(
    target === streamVideo
      ? "Picture-in-Picture opened from the visible video element."
      : "Picture-in-Picture opened from the detached backing video.",
  );
}

function getPictureInPictureTarget() {
  if (prefersDirectMobileStream()) {
    return streamVideo;
  }

  return canUseWebKitPiP(pipVideo) || typeof pipVideo.requestPictureInPicture === "function"
    ? pipVideo
    : streamVideo;
}

function canUseWebKitPiP(video) {
  return (
    typeof video.webkitSupportsPresentationMode === "function" &&
    video.webkitSupportsPresentationMode("picture-in-picture") &&
    typeof video.webkitSetPresentationMode === "function"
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
  const readiness = waitForVideoReadiness(video, 4500);
  await video.play();
  await readiness;
}

function resetVideoElement(video) {
  video.pause();
  video.srcObject = null;
  video.removeAttribute("src");
  video.load();
}

function waitForVideoReadiness(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (target.error) {
      reject(new Error(target.error.message || "media error"));
      return;
    }

    if (target.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      resolve("readyState");
      return;
    }

    const timeoutId = window.setTimeout(() => {
      cleanup();
      reject(new Error("timed out"));
    }, timeoutMs);

    function cleanup() {
      window.clearTimeout(timeoutId);
      for (const eventName of ["loadedmetadata", "loadeddata", "canplay", "playing", "error"]) {
        target.removeEventListener(eventName, onEvent);
      }
    }

    function onEvent(event) {
      cleanup();
      if (event.type === "error") {
        reject(new Error(target.error?.message || event.type));
      } else {
        resolve(event.type);
      }
    }

    for (const eventName of ["loadedmetadata", "loadeddata", "canplay", "playing", "error"]) {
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

function noteRenderedFrame(timestamp) {
  state.fpsFrameCount += 1;

  if (!state.fpsSampleTime) {
    state.fpsSampleTime = timestamp;
    return;
  }

  if (timestamp - state.fpsSampleTime > 600) {
    const fps = (state.fpsFrameCount * 1000) / (timestamp - state.fpsSampleTime);
    setMetric(fpsValue, `${fps.toFixed(1)} fps`);
    state.fpsFrameCount = 0;
    state.fpsSampleTime = timestamp;
  }
}

function renderFrame(timestamp) {
  if (state.renderSource === "worker") {
    state.animationFrame = requestAnimationFrame(renderFrame);
    return;
  }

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

  noteRenderedFrame(timestamp);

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
