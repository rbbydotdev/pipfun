const streams = new Map();

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  const { type, streamId, mimeType } = data;

  if (!type || !streamId) {
    return;
  }

  if (type === "stream-reset") {
    const stream = createStream(streamId, mimeType);
    closeControllers(stream);
    stream.closed = false;
    stream.chunks.length = 0;
    return;
  }

  if (type === "stream-chunk") {
    const stream = createStream(streamId, mimeType);
    const chunk = new Uint8Array(data.chunk);
    stream.chunks.push(chunk);
    broadcastChunk(stream, chunk);
    return;
  }

  if (type === "stream-end") {
    const stream = streams.get(streamId);

    if (!stream) {
      return;
    }

    stream.closed = true;
    flushStream(stream);
  }
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) {
    return;
  }

  if (!url.pathname.endsWith("/generated/live.webm")) {
    return;
  }

  event.respondWith(handleGeneratedVideo(url));
});

function createStream(streamId, mimeType = "video/webm") {
  if (!streams.has(streamId)) {
    streams.set(streamId, {
      mimeType,
      chunks: [],
      controllers: new Set(),
      closed: false,
    });
  }

  const stream = streams.get(streamId);
  stream.mimeType = mimeType || stream.mimeType;
  return stream;
}

function broadcastChunk(stream, chunk) {
  for (const controller of [...stream.controllers]) {
    try {
      controller.enqueue(chunk.slice());
    } catch (error) {
      console.warn("Stream controller enqueue failed:", error);
      stream.controllers.delete(controller);
    }
  }
}

function flushStream(stream) {
  if (!stream.closed) {
    return;
  }

  closeControllers(stream);
}

function closeControllers(stream) {
  for (const controller of [...stream.controllers]) {
    try {
      controller.close();
    } catch (error) {
      console.warn("Stream controller close failed:", error);
    }
  }

  stream.controllers.clear();
}

function handleGeneratedVideo(url) {
  const streamId = url.searchParams.get("stream");

  if (!streamId) {
    return new Response("Missing stream id.", { status: 400 });
  }

  const stream = createStream(streamId);
  let controllerRef = null;

  return new Response(
    new ReadableStream({
      start(controller) {
        controllerRef = controller;
        stream.controllers.add(controller);

        for (const chunk of stream.chunks) {
          try {
            controller.enqueue(chunk.slice());
          } catch (error) {
            console.warn("Historical chunk replay failed:", error);
            stream.controllers.delete(controller);
            throw error;
          }
        }

        flushStream(stream);
      },
      cancel() {
        if (controllerRef) {
          stream.controllers.delete(controllerRef);
          controllerRef = null;
        }
      },
    }),
    {
      headers: {
        "Content-Type": stream.mimeType,
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        "Accept-Ranges": "none",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
