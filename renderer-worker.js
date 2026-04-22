let offscreen = null;
let ctx = null;
let outputTrack = null;
let writer = null;
let running = false;
let frameRate = 30;
let previewEvery = 1;
let frameIndex = 0;
let lastFrameTimestamp = -Infinity;

self.addEventListener("message", (event) => {
  const data = event.data || {};

  if (data.type === "start") {
    startRenderer(data).catch((error) => {
      postError(error);
    });
  }
});

async function startRenderer({ width = 960, height = 540, frameRate: requestedRate = 30, previewEvery: requestedPreviewEvery = 1 }) {
  if (!("OffscreenCanvas" in self)) {
    throw new Error("OffscreenCanvas is not available in this worker.");
  }

  if (running) {
    return;
  }

  frameRate = requestedRate;
  previewEvery = Math.max(1, requestedPreviewEvery);
  offscreen = new OffscreenCanvas(width, height);
  ctx = offscreen.getContext("2d");

  if (!ctx) {
    throw new Error("Could not acquire a 2D context for the renderer worker.");
  }

  const generatedOutput = createGeneratedVideoOutput();
  outputTrack = generatedOutput.track;
  writer = generatedOutput.writer;
  running = true;
  frameIndex = 0;
  lastFrameTimestamp = -Infinity;

  self.postMessage({ type: "video-track", track: outputTrack }, [outputTrack]);
  self.requestAnimationFrame(renderFrame);
}

async function renderFrame(timestamp) {
  if (!running || !ctx || !offscreen || !writer) {
    return;
  }

  const minFrameDelta = 1000 / frameRate;
  if (timestamp - lastFrameTimestamp < minFrameDelta) {
    self.requestAnimationFrame(renderFrame);
    return;
  }

  lastFrameTimestamp = timestamp;
  drawScene(ctx, offscreen, timestamp * 0.001);

  const frame = new VideoFrame(offscreen, {
    timestamp: Math.round(timestamp * 1000),
  });

  try {
    await writer.ready;
    await writer.write(frame);
  } catch (error) {
    frame.close();
    postError(error);
    running = false;
    return;
  }

  frame.close();

  if (frameIndex % previewEvery === 0) {
    const bitmap = offscreen.transferToImageBitmap();
    self.postMessage({ type: "preview-frame", bitmap }, [bitmap]);
  }

  frameIndex += 1;
  self.requestAnimationFrame(renderFrame);
}

function postError(error) {
  self.postMessage({
    type: "error",
    message: error?.message || "Unknown renderer worker error.",
  });
}

function createGeneratedVideoOutput() {
  if ("VideoTrackGenerator" in self) {
    const generator = new VideoTrackGenerator();
    return {
      track: generator.track,
      writer: generator.writable.getWriter(),
    };
  }

  if ("MediaStreamTrackGenerator" in self) {
    const generator = new MediaStreamTrackGenerator({ kind: "video" });
    return {
      track: generator,
      writer: generator.writable.getWriter(),
    };
  }

  throw new Error("Neither VideoTrackGenerator nor MediaStreamTrackGenerator is available in this worker.");
}

function drawScene(context, canvas, t) {
  const { width, height } = canvas;

  context.clearRect(0, 0, width, height);

  const background = context.createLinearGradient(0, 0, width, height);
  background.addColorStop(0, "#070b12");
  background.addColorStop(0.55, "#121c2a");
  background.addColorStop(1, "#0a0f17");
  context.fillStyle = background;
  context.fillRect(0, 0, width, height);

  drawGlow(context, t, width, height);
  drawGrid(context, t, width, height);
  drawScanner(context, t, width, height);
  drawWaveBars(context, t, width, height);
  drawLabels(context, t, width, height);
  drawScanlines(context, width, height);
}

function drawGlow(context, t, width, height) {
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
    const gradient = context.createRadialGradient(orb.x, orb.y, 0, orb.x, orb.y, orb.r);
    gradient.addColorStop(0, orb.color);
    gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
  }
}

function drawGrid(context, t, width, height) {
  context.save();
  context.translate(width / 2, height * 0.62);
  context.strokeStyle = "rgba(171, 194, 224, 0.17)";
  context.lineWidth = 1;

  for (let i = -11; i <= 11; i += 1) {
    context.beginPath();
    context.moveTo(i * 48, -200);
    context.lineTo(i * 78, 180);
    context.stroke();
  }

  for (let row = 0; row < 8; row += 1) {
    const y = row * 32;
    const spread = 480 + row * 55;
    context.beginPath();
    context.moveTo(-spread, y);
    context.lineTo(spread, y);
    context.stroke();
  }

  context.restore();

  context.save();
  context.translate(width * 0.5, height * 0.48);
  context.rotate(t * 0.12);
  context.strokeStyle = "rgba(255, 240, 220, 0.22)";
  context.lineWidth = 2;

  for (let ring = 1; ring <= 3; ring += 1) {
    context.beginPath();
    context.arc(0, 0, 55 * ring, 0, Math.PI * 2);
    context.stroke();
  }

  context.beginPath();
  context.moveTo(-190, 0);
  context.lineTo(190, 0);
  context.moveTo(0, -190);
  context.lineTo(0, 190);
  context.stroke();
  context.restore();
}

function drawScanner(context, t, width, height) {
  context.save();
  context.strokeStyle = "rgba(206, 249, 125, 0.85)";
  context.lineWidth = 2.5;
  context.shadowBlur = 18;
  context.shadowColor = "rgba(206, 249, 125, 0.55)";
  context.beginPath();
  const y = height * (0.18 + ((Math.sin(t * 1.4) + 1) / 2) * 0.5);
  context.moveTo(0, y);
  context.lineTo(width, y);
  context.stroke();
  context.restore();
}

function drawWaveBars(context, t, width, height) {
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
    const gradient = context.createLinearGradient(x, bandY - magnitude, x, bandY);
    gradient.addColorStop(0, "rgba(115, 214, 255, 0.92)");
    gradient.addColorStop(1, "rgba(255, 143, 67, 0.4)");
    context.fillStyle = gradient;
    context.fillRect(x, bandY - magnitude, barWidth, magnitude);
  }
}

function drawLabels(context, t, width, height) {
  context.save();
  context.fillStyle = "#f5ebdd";
  context.font = "600 28px Chakra Petch";
  context.fillText("PIP // WORKER FEED", 34, 48);

  context.fillStyle = "rgba(243, 232, 216, 0.84)";
  context.font = "500 16px Chakra Petch";
  context.fillText("OFFSCREENCANVAS -> VIDEO TRACK", 36, 74);

  context.fillStyle = "#cef97d";
  context.font = "500 18px Chakra Petch";
  context.fillText(`FRAME ${String(Math.floor(t * 60)).padStart(6, "0")}`, width - 240, 48);

  context.fillStyle = "rgba(255, 255, 255, 0.78)";
  context.fillText(new Date().toLocaleTimeString(), width - 172, 74);

  const pulse = 0.52 + ((Math.sin(t * 3.5) + 1) / 2) * 0.48;
  context.fillStyle = `rgba(255, 143, 67, ${pulse})`;
  context.beginPath();
  context.arc(width - 42, height - 44, 10, 0, Math.PI * 2);
  context.fill();

  context.strokeStyle = "rgba(255, 255, 255, 0.22)";
  context.lineWidth = 1;
  context.strokeRect(24, 24, width - 48, height - 48);
  context.restore();
}

function drawScanlines(context, width, height) {
  context.save();
  context.strokeStyle = "rgba(255, 255, 255, 0.028)";
  context.lineWidth = 1;

  for (let y = 0; y < height; y += 4) {
    context.beginPath();
    context.moveTo(0, y);
    context.lineTo(width, y);
    context.stroke();
  }

  context.restore();
}
