import { generateMessageIDV2 } from "baileys";

export function sendRejectionReason(code) {
  switch (code) {
    case "463": return "WhatsApp 拒绝发起此会话（463：账号受限或缺少联系许可）";
    case "479": return "WhatsApp 拒绝消息（479：设备会话或收件地址异常）";
    default: return code ? `WhatsApp 拒绝消息（${code}）` : "WhatsApp 拒绝消息";
  }
}

export function sendRejectionCode(value) {
  return /^\d{2,5}$/.test(String(value ?? "")) ? String(value) : "";
}

// Listen before sending so a fast rejection cannot be lost while the HTTP request is still open.
export async function sendWithAcknowledgement(socket, jid, content, options, timeoutMs = 8000) {
  const id = generateMessageIDV2(socket.user?.id);
  let resolveAck;
  const ack = new Promise(resolve => { resolveAck = resolve; });
  const onAck = node => { if (node?.attrs?.id === id) resolveAck(node); };
  const onClose = () => resolveAck(undefined);
  let timer;
  socket.ws.on("CB:ack,class:message", onAck);
  socket.ws.on("close", onClose);
  try {
    const message = await socket.sendMessage(jid, content, { ...options, messageId: id });
    const remoteJid = message?.key?.remoteJid || jid;
    timer = setTimeout(onClose, timeoutMs);
    const response = await ack;
    if (!response) {
      throw Object.assign(new Error("WhatsApp 未确认接收消息，请核对后再决定是否重试"), {
        status: 502, code: "baileys_delivery_unknown", remoteId: id, remoteJid,
      });
    }
    if (response.attrs.error) {
      const code = sendRejectionCode(response.attrs.error);
      throw Object.assign(new Error(sendRejectionReason(code)), {
        status: 422, code: "wa_send_rejected", rejectionCode: code, remoteId: id, remoteJid,
      });
    }
    return message;
  } finally {
    clearTimeout(timer);
    socket.ws.off("CB:ack,class:message", onAck);
    socket.ws.off("close", onClose);
  }
}
