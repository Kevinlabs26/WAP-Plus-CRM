import { jidNormalizedUser, proto } from "baileys";

const ranks = { delivered: 1, read: 2, played: 3 };

export function strongerReceipt(current, incoming) {
  return (ranks[incoming] || 0) > (ranks[current] || 0) ? incoming : current;
}

export function directReceiptAlternate(address, candidate) {
  const jid = jidNormalizedUser(address);
  const alternate = jidNormalizedUser(candidate);
  const opposite = (pn, lid) => /^\d+@s\.whatsapp\.net$/.test(pn) && /^\d+@lid$/.test(lid);
  return opposite(jid, alternate) || opposite(alternate, jid) ? alternate : undefined;
}

export function historyRecipientReceipt(message, alternate) {
  const key = message.key;
  const jid = jidNormalizedUser(key?.remoteJid);
  if (!key?.id || key.fromMe !== true || !/^\d+@(s\.whatsapp\.net|lid)$/.test(jid)) return;
  const status = proto.WebMessageInfo.Status;
  let receipt = {
    [status.DELIVERY_ACK]: "delivered",
    [status.READ]: "read",
    [status.PLAYED]: "played",
  }[message.status];
  for (const item of message.userReceipt || []) {
    const user = jidNormalizedUser(item?.userJid);
    if (!user || (user !== jid && user !== alternate)) continue;
    const evidence = Number(item.playedTimestamp) > 0 ? "played"
      : Number(item.readTimestamp) > 0 ? "read"
      : Number(item.receiptTimestamp) > 0 ? "delivered" : undefined;
    receipt = strongerReceipt(receipt, evidence);
  }
  return receipt;
}

// Keep receipts that reach the socket before its outgoing message echo.
export function createRecentRecipientReceipts(now = Date.now) {
  const entries = new Map();
  const ttl = 120_000;
  return {
    get(jid, id) {
      const key = jidNormalizedUser(jid) + "\0" + id;
      const entry = entries.get(key);
      if (entry && now() - entry.at < ttl) return entry.receipt;
      entries.delete(key);
    },
    remember(jid, id, receipt) {
      const key = jidNormalizedUser(jid) + "\0" + id;
      const merged = strongerReceipt(this.get(jid, id), receipt);
      entries.delete(key);
      entries.set(key, { receipt: merged, at: now() });
      while (entries.size > 2000) entries.delete(entries.keys().next().value);
      return merged;
    },
  };
}
