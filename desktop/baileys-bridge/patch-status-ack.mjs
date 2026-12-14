import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const receiver = join(dirname(require.resolve("baileys")), "Socket", "messages-recv.js");
const source = await readFile(receiver, "utf8");

// Keep Baileys' live and offline Status routing. The CRM filters Status, so
// acknowledge it on the wire without decrypting or importing it as a chat.
const newline = source.includes("\r\n") ? "\r\n" : "\n";
const upstreamHandler = [
  "    const handleStatus = async (node) => {",
  "        const from = node.attrs.from;",
  "        if (!from || (!isJidStatusBroadcast(from) && !isJidGroup(from) && !isJidNewsletter(from))) {",
  "            await sendMessageAck(node, NACK_REASONS.ParsingError);",
  "            return;",
  "        }",
  "        await handleMessage(node);",
  "    };",
].join(newline);
const ackOnlyHandler = "    const handleStatus = (node) => sendMessageAck(node);";
const listener = "await processNode('status', node, 'processing status', handleStatus);";
const queueHandler = "['status', handleStatus]";

if (!source.includes(listener) || !source.includes(queueHandler) ||
    (!source.includes(ackOnlyHandler) && !source.includes(upstreamHandler))) {
  throw new Error("Review the WhatsApp Status acknowledgement patch for this Baileys version.");
}
if (!source.includes(ackOnlyHandler)) {
  await writeFile(receiver, source.replace(upstreamHandler, ackOnlyHandler));
}
