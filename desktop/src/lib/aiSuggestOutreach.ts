import type { Contact, Message } from "@/types/crm";
import type { AiDecisionDetails } from "./aiDecisionDetails.ts";
import {
  collectNonMuseOutreachSources,
  isNonMuseOutreachEvidenceGrounded,
  tryParseStructuredOutreachDecision,
} from "./outreachDecisionHelpers.ts";
import { VERIFIED_FIRST_CONTACT } from "./aiSuggestPrompts.ts";
import {
  type AiSource,
  type SuggestResult,
  type GenerateSuggestionsResult,
  parseSuggestionsJson,
} from "./aiSuggestParsers.ts";

/** Finalize non-Muse structured proactive outreach decisions with evidence checks. */
export function finalizeNonMuseOutreachDecision(
  rawContent: string,
  source: AiSource,
  toneLabel: string,
  contact: Contact | undefined,
  sortedMessages: Message[],
  verifiedFirstContact: boolean,
  decisionDetails: AiDecisionDetails | undefined,
  finish: (suggestions: SuggestResult[], source: AiSource) => GenerateSuggestionsResult
): GenerateSuggestionsResult {
  const decision = tryParseStructuredOutreachDecision(rawContent);
  if (decision) {
    if (decision.action === "skip") {
      return {
        suggestions: [],
        source,
        fallback: false,
        outreachDecision: decision,
        decisionDetails: { ...decisionDetails, reason: decision.reason },
      };
    }
    const sources = collectNonMuseOutreachSources(contact, sortedMessages);
    const evidence =
      verifiedFirstContact && decision.action === "send"
        ? VERIFIED_FIRST_CONTACT
        : isNonMuseOutreachEvidenceGrounded(decision.evidence, sources)
        ? decision.evidence
        : undefined;
    const grounded = !!evidence;
    const needsReview = decision.action === "draft" || !grounded || !decision.reason;
    const reason = needsReview
      ? decision.action === "draft" && decision.reason
        ? decision.reason
        : "缺少可核对的联系依据，需要人工确认"
      : decision.reason;
    const built = finish([{ id: `ai-${Date.now()}-outreach`, text: decision.text }], source);
    return built.fallback
      ? built
      : {
          ...built,
          outreachDecision: { action: needsReview ? "draft" : "send", text: decision.text },
          decisionDetails: {
            ...decisionDetails,
            reason,
            ...(evidence ? { evidence } : {}),
          },
        };
  }
  const fallbackList = parseSuggestionsJson(rawContent, toneLabel, 1);
  const built = finish(fallbackList, source);
  return built.fallback
    ? built
    : {
        ...built,
        outreachDecision: { action: "draft", text: built.suggestions[0]!.text },
        decisionDetails: {
          ...decisionDetails,
          reason: "模型未返回结构化发送依据，已转为草稿待人工确认",
        },
      };
}

/** Generate template replies only when explicit mock mode is selected without custom prompts. */
export function mockSuggestions(name: string, cue: string): SuggestResult[] {
  const zh = /[\u4e00-\u9fff]/.test(cue) || /[\u4e00-\u9fff]/.test(name);
  const label = name && name !== "there" ? name : "您";
  const shortCue = cue.trim().slice(0, 36);

  if (zh) {
    return [
      {
        id: `mock-${Date.now()}-1`,
        text: shortCue
          ? `收到，关于「${shortCue}${cue.length > 36 ? "…" : ""}」这件事，我先帮你理一下。你最希望我先说明哪一部分？`
          : "收到，我先了解一下你的情况。你希望我先帮你处理哪一部分？",
        tone: "自然",
      },
      {
        id: `mock-${Date.now()}-2`,
        text: shortCue
          ? `明白了～「${shortCue}${cue.length > 36 ? "…" : ""}」我可以继续帮你确认。方便再补充一点背景吗？`
          : `${label}，明白了。方便再告诉我一点具体情况吗？`,
        tone: "友好",
      },
      {
        id: `mock-${Date.now()}-3`,
        text: "我先确认一下你的重点，确认后给你一个更准确的回复。",
        tone: "稳妥",
      },
    ];
  }

  return [
    {
      id: `mock-${Date.now()}-1`,
      text: shortCue
        ? `Thanks for your message about “${shortCue}${cue.length > 36 ? "…" : ""}”. Let me understand the situation a little better — what would you like me to help with first?`
        : "Thanks for your message. Let me understand the situation a little better — what would you like me to help with first?",
      tone: "Natural",
    },
    {
      id: `mock-${Date.now()}-2`,
      text: `Got it, ${name}. Could you share a little more context so I can give you a useful answer?`,
      tone: "Friendly",
    },
    {
      id: `mock-${Date.now()}-3`,
      text: "Let me confirm the main point first, then I’ll give you a more accurate reply.",
      tone: "Careful",
    },
  ];
}
