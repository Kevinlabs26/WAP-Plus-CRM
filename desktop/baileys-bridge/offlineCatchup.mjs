import { getBinaryNodeChild } from "baileys";

const OFFLINE_PREVIEW = "CB:ib,,offline_preview";
const OFFLINE_COMPLETE = "CB:ib,,offline";
const BATCH_INTERVAL_MS = 10_000;
const MAX_IDLE_REQUESTS = 3;

// Baileys #2926: the SDK requests the first 100 items when it sees offline_preview.
export function continueOfflineCatchup(socket, canReceive, logger) {
  const { ws } = socket;
  let timer;
  let frames = 0;
  let lastFrames = 0;
  let idleRequests = 0;
  let requests = 0;
  let sending = false;

  const countFrame = (frame) => {
    if (frame?.attrs?.offline !== undefined) frames++;
  };

  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    ws.off("frame", countFrame);
  };

  const requestMore = async () => {
    if (!ws.isOpen || !canReceive() || sending || !timer) return;
    if (frames === lastFrames && idleRequests >= MAX_IDLE_REQUESTS) return;
    idleRequests = frames === lastFrames ? idleRequests + 1 : 0;
    lastFrames = frames;
    sending = true;
    try {
      await socket.sendNode({
        tag: "ib",
        attrs: {},
        content: [{ tag: "offline_batch", attrs: { count: "100" } }],
      });
      requests++;
    } catch (error) {
      logger.warn({ code: error?.output?.statusCode }, "WhatsApp offline catch-up request failed");
    } finally {
      sending = false;
    }
  };

  ws.on(OFFLINE_PREVIEW, (node) => {
    if (timer || getBinaryNodeChild(node, "offline_preview")?.attrs?.count === "0") return;
    frames = lastFrames = idleRequests = requests = 0;
    ws.on("frame", countFrame);
    timer = setInterval(() => void requestMore(), BATCH_INTERVAL_MS);
    timer.unref?.();
  });
  ws.on(OFFLINE_COMPLETE, () => {
    if (requests) logger.warn({ frames, requests }, "WhatsApp offline catch-up completed");
    stop();
  });
  socket.registerSocketEndHandler(stop);
}
