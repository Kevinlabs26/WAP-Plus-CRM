import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const receiver = join(dirname(require.resolve("baileys")), "Socket", "messages-recv.js");
const source = await readFile(receiver, "utf8");

// Baileys #2958 routes Status as a message. Use a positive ACK for filtered
// Status and keep the SDK's receive ordering for other nodes.
const offlineProcessor = "    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([";
const notificationHandler = "        ['notification', handleNotification]";
const statusListener = "    ws.on('CB:status', (node) => {";
const statusHandler = "        ['status', handleStatus]";

if (!(source.includes(statusListener) && source.includes(statusHandler))) {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const upstreamListener = [
    "    ws.on('CB:status', async (node) => {",
    "        await processNode('message', node, 'processing status', handleMessage);",
    "    });",
  ].join(newline);
  if (source.includes(statusHandler) ||
      ![offlineProcessor, notificationHandler, upstreamListener].every(anchor => source.includes(anchor))) {
    throw new Error("Review the WhatsApp Status acknowledgement patch for this Baileys version.");
  }

  const patched = source
    .replace(offlineProcessor, [
      "    const handleStatus = (node) => sendMessageAck(node);",
      offlineProcessor,
    ].join(newline))
    .replace(notificationHandler, [notificationHandler + ",", statusHandler].join(newline))
    .replace(upstreamListener, [
      statusListener,
      "        const context = 'acking status stanza';",
      "        return processNode('status', node, context, handleStatus)",
      "            .catch(error => onUnexpectedError(error, context));",
      "    });",
    ].join(newline));
  await writeFile(receiver, patched);
}
