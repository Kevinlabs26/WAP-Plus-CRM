import type { ChannelId } from "@/channels";
import type { Contact, Message } from "@/types/crm";
import { useAppStore } from "@/store/appStore";
import { abortable } from "./abortable";
import type { AutoReplyPhase } from "./autoReplyRuntime";
import { logAutoDecision, mediaInFlight, mediaResyncAt } from "./aiAutoReplyState";

/** Ensure unanswered inbound voice messages have audio payloads downloaded and transcribed. */
export async function transcribeUnansweredVoices(opts: {
  chatId: string;
  contact: Contact;
  accountId: string | undefined;
  channelId: ChannelId;
  voices: Message[];
  signal: AbortSignal;
  runtime: (phase: AutoReplyPhase, reason?: string) => void;
}): Promise<"retry" | "stop" | void> {
  const { chatId, contact, accountId, channelId, voices, signal, runtime } = opts;
  const state = useAppStore.getState();
  for (const voice of voices) {
    if (signal.aborted) return "stop";
    runtime("transcribing");
    if (!voice.mediaUrl) {
      const { reloadMedia } = await import("@/components/chat/reloadMediaAction");
      const { resolveMessageKeyFrom } = await import("@/components/chat/resolveMessageKey");
      await abortable(
        reloadMedia({
          message: voice,
          sourceMessage: voice,
          isBaileys: channelId === "baileys",
          chatConnected: true,
          chatAccountId: accountId || "",
          activeContactName: contact.name,
          mediaResyncAt,
          mediaInFlight,
          setMediaBusyId: () => {},
          resolveMessageKey: (message) => resolveMessageKeyFrom(message, [contact], contact.id),
          updateMessageDelivery: state.updateMessageDelivery,
          pushToast: () => {},
          quiet: true,
          signal,
        }),
        signal
      );
    }
    if (signal.aborted) return "stop";
    const current = useAppStore.getState().messages.find((item) => item.id === voice.id);
    if (!current?.mediaUrl) {
      runtime("waiting", current?.mediaError || "语音文件尚未加载，稍后重试");
      return "retry";
    }
    const { transcribeVoice } = await import("@/lib/transcribeVoice");
    const result = await abortable(
      transcribeVoice(current.mediaUrl, current.mediaMime || "audio/ogg", state.settings, { signal, language: "" }),
      signal
    );
    if (signal.aborted || !useAppStore.getState().messages.some((item) => item.id === voice.id && item.chatId === chatId)) {
      return "stop";
    }
    if (result.fallback || result.error || !result.text.trim()) {
      logAutoDecision(contact.id, "自动回复：语音未识别", result.error || "转写为空，请人工处理");
      runtime("human", result.error || "语音转写为空");
      return /正在转写|fetch|network|timeout|超时|\b(?:429|5\d\d)\b/i.test(result.error || "") ? "retry" : "stop";
    }
    useAppStore.getState().patchMessage(voice.id, { transcript: result.text.trim() });
  }
}
