import { sendWithAcknowledgement } from "./sendAcknowledgement.mjs";

/**
 * Build the session dependencies object expected by httpServer.mjs routes.
 */
export function buildSessionHttpDeps({
  accountId,
  token,
  port,
  storage,
  eventStream,
  events,
  getSequence,
  getEventsDroppedThrough,
  transport,
  directory,
  actions,
  avatarService,
  groupService,
  groupWriteService,
  blocklistService,
  mediaToDataUrl,
  upsertContact,
  push,
}) {
  return {
    get token() { return token; },
    get port() { return port; },
    get deletionEvents() { return storage.deletionJournal.snapshot(); },
    eventSpool: storage.eventSpool,
    eventStream,
    get events() { return events; },
    get sequence() { return getSequence(); },
    get eventsDroppedThrough() { return getEventsDroppedThrough(); },
    get connection() { return transport.getConnection(); },
    set connection(value) { transport.setConnection(value); },
    get qrDataUrl() { return transport.getQrDataUrl(); },
    set qrDataUrl(value) { transport.setQrDataUrl(value); },
    get lastError() { return transport.getLastError(); },
    set lastError(value) { transport.setLastError(value); },
    get socket() { return transport.getSocket(); },
    get messages() { return storage.messages; },
    get contacts() { return storage.contacts; },
    get accountId() { return accountId; },
    get labels() { return storage.labels; },
    get chatLabelIds() { return storage.chatLabelIds; },
    get products() { return storage.products; },
    statusPayload: transport.statusPayload,
    snapshot: directory.snapshot,
    scheduleAvatarsForActive: avatarService.scheduleAvatarsForActive,
    hydrateGroupSubjects: directory.hydrateGroupSubjects,
    groupService,
    groupWriteService,
    blocklistService,
    ingestStoreChats(chats) {
      for (const chat of chats || []) {
        try { directory.applyChatRecord(chat); } catch { /* ignore */ }
      }
      directory.recoverChatLastMessages(chats, "socket.store");
    },
    ingestStoreContacts(people) {
      for (const person of people || []) {
        try { directory.upsertWaContact(person); } catch { /* ignore */ }
      }
    },
    findContactByAnyJid: avatarService.findContactByAnyJid,
    enqueueAvatar: avatarService.enqueueAvatar,
    fetchAvatarHd: avatarService.fetchAvatarHd,
    fetchAvatarForJids: avatarService.fetchAvatarForJids,
    selfJidCandidates: transport.selfJidCandidates,
    resolveSendJid: actions.resolveSendJid,
    sendMessage: (jid, content, options) => sendWithAcknowledgement(transport.getSocket(), jid, content, options),
    requestPairingCode: actions.requestPairingCode,
    checkWhatsAppNumbers: actions.checkWhatsAppNumbers,
    getPrivacySettings: actions.getPrivacySettings,
    updatePrivacySettings: actions.updatePrivacySettings,
    mediaToDataUrl,
    findStoredMessageByKey: storage.findStoredMessageByKey,
    upsertContact,
    deferFullHistorySync: actions.scheduleDeferredFullHistorySync,
    rawWaByMsgId: storage.rawWaByMsgId,
    loadRawWaById: storage.rawMediaStore.load,
    getRawWaByKey: storage.getRawWaByKey,
    requestFullHistorySync: actions.requestFullHistorySync,
    connect: transport.connect,
    push,
  };
}
