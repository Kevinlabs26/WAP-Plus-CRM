import type { Contact, Message } from "@/types/crm";
import type { AppSettings } from "@/store/appStore";
import { geminiGenerate } from "./gemini.ts";
import { VERTEX_DEFAULT_MODEL } from "./vertexAi.ts";
import { geminiCredentials } from "./aiProviders.ts";
import { buildAiTimeContext } from "./aiTimeContext.ts";
import {
  SINGLE_REPLY_TOKENS,
  MULTI_REPLY_TOKENS,
  type SuggestionRewriteRequest,
  buildSystemPrompt,
  buildUserPrompt,
} from "./aiSuggestPrompts.ts";
import {
  type SuggestResult,
  type GenerateSuggestionsResult,
  suggestionsJsonSchema,
  parseSuggestionsJson,
  completedSuggestions,
} from "./aiSuggestParsers.ts";
import { extractInboundVisionImages } from "./aiVisionInput.ts";

function isVisionRejectedError(error: unknown): boolean {
  return error instanceof Error && /\b(?:Gemini|Vertex AI)\s+400\b/i.test(error.message);
}

/** Execute raw JSON/decision request against Gemini or Vertex AI with vision fallback. */
export async function geminiSuggestRaw(
  contact: Contact | undefined,
  messages: Message[],
  settings: AppSettings,
  auto?: boolean,
  replyTo?: Message,
  signal?: AbortSignal,
  outreach?: string,
  count?: 1 | 3,
  outreachDecision?: boolean,
  groupReplyDecision?: boolean,
  allowVision = true
): Promise<string> {
  const visionImages = allowVision ? extractInboundVisionImages(messages, replyTo) : [];
  try {
    return await geminiGenerate({
      ...geminiCredentials(settings),
      model: settings.aiModel.trim() || undefined,
      system: buildSystemPrompt(
        contact, settings, auto, replyTo, count, true, outreachDecision, groupReplyDecision, false, visionImages.length > 0
      ),
      user: buildUserPrompt(contact, messages, auto, replyTo, buildAiTimeContext(contact, settings), {
        count, outreach, outreachDecision, groupReplyDecision, compact: settings.aiContextMode === "compact",
      }),
      inlineImages: visionImages.length ? visionImages.map(({ mimeType, data }) => ({ mimeType, data })) : undefined,
      temperature: auto ? 0.3 : 0.7,
      json: true,
      maxOutputTokens: SINGLE_REPLY_TOKENS,
      signal,
      feature: outreach ? "outreach" : auto ? "autoReply" : "suggestion",
    });
  } catch (error) {
    if (allowVision && visionImages.length > 0 && !signal?.aborted && isVisionRejectedError(error)) {
      return geminiSuggestRaw(
        contact, messages, settings, auto, replyTo, signal, outreach, count, outreachDecision, groupReplyDecision, false
      );
    }
    throw error;
  }
}

/** Execute reply suggestion request against Gemini or Vertex AI with streaming & vision fallback. */
export async function geminiSuggest(
  contact: Contact | undefined,
  messages: Message[],
  settings: AppSettings,
  auto?: boolean,
  replyTo?: Message,
  signal?: AbortSignal,
  onProgress?: (result: GenerateSuggestionsResult) => void,
  outreach?: string,
  count?: 1 | 3,
  allowVision = true,
  rewrite?: SuggestionRewriteRequest
): Promise<SuggestResult[]> {
  let published = 0;
  const model = settings.aiModel.trim() || (settings.aiProvider === "vertex" ? VERTEX_DEFAULT_MODEL : undefined);
  const isGemini35Flash = model === "gemini-3.5-flash";
  const effectiveCount = rewrite ? 1 : count;
  const maxSuggestions = auto || replyTo || rewrite ? 1 : effectiveCount ?? 3;
  const replyTokens = maxSuggestions === 1 ? SINGLE_REPLY_TOKENS : MULTI_REPLY_TOKENS;
  const visionImages = allowVision ? extractInboundVisionImages(messages, replyTo) : [];
  try {
    const content = await geminiGenerate({
      ...geminiCredentials(settings),
      model,
      system: buildSystemPrompt(contact, settings, auto, replyTo, effectiveCount, true, false, false, false, visionImages.length > 0),
      user: buildUserPrompt(contact, messages, auto, replyTo, buildAiTimeContext(contact, settings), {
        count: effectiveCount, outreach, rewrite, compact: settings.aiContextMode === "compact",
      }),
      inlineImages: visionImages.length ? visionImages.map(({ mimeType, data }) => ({ mimeType, data })) : undefined,
      temperature: auto ? 0.3 : 0.7,
      responseJsonSchema: suggestionsJsonSchema(maxSuggestions),
      // Leave room for both thinking and the completed JSON reply.
      maxOutputTokens: isGemini35Flash ? 4096 : replyTokens,
      thinkingLevel: isGemini35Flash ? "LOW" : undefined,
      signal,
      onText: onProgress
        ? (raw) => {
            const suggestions = completedSuggestions(raw, "Gemini", maxSuggestions);
            if (suggestions.length > published) {
              published = suggestions.length;
              onProgress({ suggestions, source: settings.aiProvider === "vertex" ? "vertex" : "gemini", fallback: false });
            }
          }
        : undefined,
      feature: outreach ? "outreach" : auto ? "autoReply" : "suggestion",
    });
    return parseSuggestionsJson(content, "Gemini", maxSuggestions);
  } catch (error) {
    if (allowVision && visionImages.length > 0 && !signal?.aborted && isVisionRejectedError(error)) {
      return geminiSuggest(contact, messages, settings, auto, replyTo, signal, onProgress, outreach, count, false, rewrite);
    }
    throw error;
  }
}
