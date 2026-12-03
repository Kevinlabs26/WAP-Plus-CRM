import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const receiver = join(dirname(require.resolve("baileys")), "Socket", "messages-recv.js");
const source = await readFile(receiver, "utf8");

// Baileys #2858 / #2883. Keep offline status nodes in the SDK's receive queue.
const offlineProcessor = "    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([";
const notificationHandler = "        ['notification', handleNotification]";
const messageAckListener = "    ws.on('CB:ack,class:message', (node) => {";
const statusListener = "    ws.on('CB:status', (node) => {";
const statusHandler = "        ['status', handleStatus]";

if (!(source.includes(statusListener) && source.includes(statusHandler))) {
  if (source.includes("'CB:status'") || source.includes(statusHandler) ||
      ![offlineProcessor, notificationHandler, messageAckListener].every(anchor => source.includes(anchor))) {
    throw new Error("Review the WhatsApp Status acknowledgement patch for this Baileys version.");
  }

  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const patched = source
    .replace(offlineProcessor, [
      "    const handleStatus = (node) => sendMessageAck(node);",
      offlineProcessor,
    ].join(newline))
    .replace(notificationHandler, [notificationHandler + ",", statusHandler].join(newline))
    .replace(messageAckListener, [
      statusListener,
      "        const context = 'acking status stanza';",
      "        return processNode('status', node, context, handleStatus)",
      "            .catch(error => onUnexpectedError(error, context));",
      "    });",
      messageAckListener,
    ].join(newline));
  await writeFile(receiver, patched);
}
