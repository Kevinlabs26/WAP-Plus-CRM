import { useEffect, useRef, useState } from "react";
import type { ChannelId } from "@/channels";
import type { AppState } from "@/store/appStore";
import { translateCurrent } from "@/i18n";
import { beginVoiceRecording, type VoiceSession } from "./beginVoiceRecording";
import { finishVoiceRecording } from "./endVoiceRecording";
import type { VoiceRecordResult } from "@/lib/voiceRecord";
import { setVoiceRecordingActive } from "@/lib/composerActivity";

type UseVoiceRecordingOptions = {
  chatId?: string;
  isBaileys: boolean;
  sending: boolean;
  chatConnected: boolean;
  pushToast: AppState["pushToast"];
  setBaileysLoginOpen: AppState["setBaileysLoginOpen"];
  setSending: (sending: boolean) => void;
  resolveRecipient: () => {
    contact: { id: string } | null;
    recipient: string | null;
  };
  channelId: ChannelId;
  selectedPhoneId: string | null;
  chatAccountId: string | null | undefined;
  enqueueOutgoingMessage: AppState["enqueueOutgoingMessage"];
  patchMessage: AppState["patchMessage"];
  updateMessageDelivery: AppState["updateMessageDelivery"];
  guardBlockedSend: () => boolean;
  stickToBottom: () => void;
};

/**
 * Voice note state machine extracted from ChatPanel; keeps live waveform/clock reads
 * outside parent React state to prevent 1Hz full-panel re-renders during recording.
 */
export function useVoiceRecording(opts: UseVoiceRecordingOptions) {
  const voiceSessionRef = useRef<VoiceSession | null>(null);
  const voicePressRef = useRef(false);
  const voiceRequestRef = useRef(0);
  const finishingRef = useRef(false);
  const voiceActivityOwnerRef = useRef<object>({});
  const [preview, setPreview] = useState<VoiceRecordResult | null>(null);
  const [recording, setRecording] = useState(false);
  const [voicePaused, setVoicePaused] = useState(false);

  useEffect(() => {
    const owner = voiceActivityOwnerRef.current;
    setVoiceRecordingActive(owner, recording);
    return () => setVoiceRecordingActive(owner, false);
  }, [recording]);

  // Keep reader callbacks referentially stable without requiring useCallback in lightweight test mocks.
  const readVoiceLevelRef = useRef(() => voiceSessionRef.current?.level() || 0);
  const readVoiceDurationRef = useRef(
    () => voiceSessionRef.current?.durationSec() || 0
  );

  useEffect(() => {
    return () => {
      voiceRequestRef.current++;
      voicePressRef.current = false;
      voiceSessionRef.current?.cancel();
      voiceSessionRef.current = null;
      setPreview(null);
      setRecording(false);
      setVoicePaused(false);
    };
  }, [opts.chatId, opts.chatAccountId, opts.channelId, opts.selectedPhoneId]);

  const beginVoice = () => {
    if (preview || finishingRef.current) return;
    if (!opts.guardBlockedSend()) return;
    return beginVoiceRecording({
      isBaileys: opts.isBaileys,
      sending: opts.sending,
      recording,
      chatConnected: opts.chatConnected,
      pushToast: opts.pushToast,
      setBaileysLoginOpen: opts.setBaileysLoginOpen,
      resolveRecipient: opts.resolveRecipient,
      voicePressRef,
      voiceRequestRef,
      voiceSessionRef,
      setRecording,
      setVoicePaused,
    });
  };

  const toggleVoicePause = () => {
    const session = voiceSessionRef.current;
    if (!session) return;
    try {
      if (voicePaused) session.resume();
      else session.pause();
      setVoicePaused(!voicePaused);
    } catch (error) {
      opts.pushToast(
        error instanceof Error ? error.message : "无法切换录音状态",
        "error"
      );
    }
  };

  const endVoice = async (send: boolean, previewOnly = false) => {
    if (finishingRef.current) return;
    if (send && preview && !previewOnly) {
      if (!opts.guardBlockedSend()) return;
      if (!opts.chatConnected) {
        opts.pushToast(translateCurrent("chat.connectFirst"), "error");
        opts.setBaileysLoginOpen(true);
        return;
      }
    }
    finishingRef.current = true;
    const request = ++voiceRequestRef.current;
    voicePressRef.current = false;
    const session = voiceSessionRef.current || preview;
    voiceSessionRef.current = null;
    setVoicePaused(false);
    setPreview(null);
    try {
      await finishVoiceRecording(send, session, {
        pushToast: opts.pushToast,
        setRecording,
        setSending: opts.setSending,
        resolveRecipient: opts.resolveRecipient,
        stickToBottom: opts.stickToBottom,
        enqueueOutgoingMessage: opts.enqueueOutgoingMessage,
        patchMessage: opts.patchMessage,
        updateMessageDelivery: opts.updateMessageDelivery,
        chatId: opts.chatId,
        channelId: opts.channelId,
        selectedPhoneId: opts.selectedPhoneId,
        chatAccountId: opts.chatAccountId,
        onPreview: previewOnly
          ? (result) => {
              if (request === voiceRequestRef.current) setPreview(result);
            }
          : undefined,
      });
    } finally {
      finishingRef.current = false;
    }
  };

  /** Resets voice recording state when switching chats or collapsing a card. */
  const resetVoice = () => {
    voiceRequestRef.current++;
    voicePressRef.current = false;
    voiceSessionRef.current?.cancel();
    voiceSessionRef.current = null;
    setRecording(false);
    setVoicePaused(false);
    setPreview(null);
  };

  return {
    recording,
    preview,
    preparePreview: () => endVoice(true, true),
    voicePaused,
    beginVoice,
    toggleVoicePause,
    endVoice,
    readVoiceLevel: readVoiceLevelRef.current,
    readVoiceDuration: readVoiceDurationRef.current,
    resetVoice,
  };
}
