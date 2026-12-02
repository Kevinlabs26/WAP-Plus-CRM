import type { AppState } from "@/store/appStore";
import { gatedMediaSend } from "@/channels/mediaGate";
import {
  baileysSendDocument,
  baileysSendGif,
  baileysSendImage,
  baileysSendSticker,
  baileysSendVoice,
  baileysSendVideo,
} from "@/lib/baileys";
import type { Message } from "@/types/crm";
import { translateCurrent } from "@/i18n";
import { MAX_VOICE_NOTE_SECONDS } from "@/lib/mediaBlob";
import { isDeliveryUncertain } from "@/store/outgoingRetry";

type RetryMessageActionDeps = {
  id: string;
  message: Message | undefined;
  isBaileys: boolean;
  chatConnected: boolean;
  chatAccountId: string;
  setMediaBusyId: (id: string | null) => void;
  updateMessageDelivery: AppState["updateMessageDelivery"];
  pushToast: AppState["pushToast"];
  requestConfirm: AppState["requestConfirm"];
  readMessage?: (id: string) => Message | undefined;
  openScheduledPlans?: () => void;
  openBroadcast?: () => void;
};

export async function retryMessage({
  id,
  message,
  isBaileys,
  chatConnected,
  chatAccountId,
  setMediaBusyId,
  updateMessageDelivery,
  pushToast,
  requestConfirm,
  readMessage,
  openScheduledPlans,
  openBroadcast,
}: RetryMessageActionDeps) {
  if (!message || message.direction !== "out" || message.deliveryStatus !== "failed") return;
  if (message.systemKind === "broadcast_campaign") {
    pushToast(translateCurrent("broadcast.retryFromCampaign"), "info");
    openBroadcast?.();
    return;
  }
  if (message.systemKind === "scheduled_plan") {
    pushToast(translateCurrent("planQueue.retryFromPlan"), "info");
    openScheduledPlans?.();
    return;
  }
  if (isDeliveryUncertain(message)) {
    const original = message;
    if (!requestConfirm || !await requestConfirm({
      title: translateCurrent("runtime.verifyResendTitle"),
      description: translateCurrent("runtime.verifyResendDescription"),
      confirmLabel: translateCurrent("runtime.verifyResendConfirm"),
      cancelLabel: translateCurrent("runtime.verifyResendCancel"),
      tone: "danger",
    })) return;
    message = readMessage ? readMessage(id) : message;
    // 确认期间可能已收到回执、删掉消息或改了内容，不能继续发送旧快照。
    if (!message || message.deliveryStatus !== "failed" || message.body !== original.body
      || message.phoneE164 !== original.phoneE164 || message.accountId !== original.accountId
      || message.deviceId !== original.deviceId || message.channelId !== original.channelId
      || message.mediaUrl !== original.mediaUrl) return;
  }
  const sendAccountId = message.accountId || chatAccountId;
  if (message?.mediaType && !(message.systemKind === "ai_auto_reply" && message.aiReplyImageAssetId)) {
    if (
      !isBaileys ||
      !chatConnected ||
      !message.phoneE164 ||
      !message.mediaUrl
    ) {
      pushToast(
        isBaileys
          ? translateCurrent("runtime.retryMediaUnavailable")
          : translateCurrent("runtime.retryPhoneMedia"),
        "error"
      );
      return;
    }
    setMediaBusyId(id);
    updateMessageDelivery(id, {
      deliveryStatus: "pending",
      lastError: undefined,
      deliveryUncertain: false,
    });
    try {
      const target = message.phoneE164;
      const mediaUrl = message.mediaUrl;
      const type = message.mediaType.toLowerCase();
      const raw = await gatedMediaSend(
        { phoneE164: target, accountId: sendAccountId },
        () =>
          type === "image"
            ? baileysSendImage(
                target,
                mediaUrl,
                message.mediaCaption || "",
                { accountId: sendAccountId }
              )
            : type === "sticker"
              ? baileysSendSticker(target, mediaUrl, sendAccountId)
              : type === "gif"
                ? baileysSendGif(
                    target,
                    mediaUrl,
                    message.mediaCaption || "",
                    sendAccountId
                  )
                : type === "video"
                  ? baileysSendVideo(target, mediaUrl, message.mediaCaption || "", sendAccountId, undefined, (loaded, total) => {
                      const percent = Math.min(100, Math.floor(loaded / total * 100));
                      updateMessageDelivery(id, {mediaUpload:{percent,stage:percent === 100 ? "waiting" : "uploading"}});
                    })
                : type === "document"
                  ? baileysSendDocument(
                      target,
                      mediaUrl,
                      message.mediaFileName || "file",
                      {
                        mimetype:
                          message.mediaMime || "application/octet-stream",
                        caption: message.mediaCaption,
                        accountId: sendAccountId,
                      }
                    )
                  : type === "audio"
                    ? baileysSendVoice(target, mediaUrl, {
                        seconds: message.mediaSeconds,
                        mimetype: message.mediaMime,
                        ptt: message.mediaPtt !== false && (message.mediaSeconds ?? 0) < MAX_VOICE_NOTE_SECONDS,
                        accountId: sendAccountId,
                      })
                    : Promise.reject(new Error(translateCurrent("runtime.mediaRetryUnsupported")))
      );
      if (!raw) throw new Error(translateCurrent("runtime.mediaRetryUnsupported"));
      const remoteId = "id" in raw && typeof raw.id === "string" ? raw.id : undefined;
      const remoteJid = "jid" in raw && typeof raw.jid === "string" ? raw.jid : undefined;
      updateMessageDelivery(id, {
        deliveryStatus: "sent",
        mediaUpload: undefined,
        waMessageId: remoteId,
        waSendRejected: undefined,
        ...(remoteId && remoteJid ? {waKey: { id: remoteId, remoteJid, fromMe: true }} : {}),
        lastError: undefined,
      });
      pushToast(translateCurrent("runtime.mediaResent"), "success");
    } catch (error) {
      const detail = error instanceof Error ? error.message : translateCurrent("runtime.mediaResendFailed");
      updateMessageDelivery(id, {
        deliveryStatus: "failed",
        mediaUpload: undefined,
        lastError: detail,
        deliveryUncertain: (typeof error === "object" && error !== null
          && "deliveryUncertain" in error && error.deliveryUncertain === true)
          || isDeliveryUncertain({ direction: "out", deliveryStatus: "failed", lastError: detail }),
      });
      pushToast(
        error instanceof Error ? error.message : translateCurrent("runtime.mediaResendFailed"),
        "error"
      );
    } finally {
      setMediaBusyId(null);
    }
    return;
  }

  updateMessageDelivery(id, {
    deliveryStatus: "queued",
    nextAttemptAt: new Date().toISOString(),
    lastError: undefined,
    retryCount: 0,
    deliveryUncertain: false,
  });
  pushToast(translateCurrent("runtime.requeued"), "info");
}
