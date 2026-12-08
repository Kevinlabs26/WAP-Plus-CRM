import test from "node:test";
import assert from "node:assert/strict";
import {
  generateSuggestions,
  hasRealAiKey,
  resolveAiSystemPrompt,
} from "../src/lib/aiSuggest.ts";
import {
  DEFAULT_AUTO_REPLY_POLICY,
  evaluateAutoReplyDecision,
  getAutoReplyBlockReason,
  getAutoReplyOutputBlockReason,
  getRecentManualTakeover,
  getAutoReplySendError,
  isWithinAutoReplyHours,
  latestMessagesPerChat,
  normalizeAutoReplyPolicy,
  resolveAutoReplyPolicy,
} from "../src/lib/aiSafety.ts";

test('deleted or stopped auto-replies remain blocked at the final send gate',()=>{
 const now=new Date().toISOString();
 const inbound={id:'in',chatId:'chat',direction:'in',body:'Bonjour',sentAt:now};
 const reply={id:'out',chatId:'chat',direction:'out',systemKind:'ai_auto_reply',body:'Bonjour',sentAt:now};
 const settings={aiReplyMode:'auto',aiAutoReplyPolicy:{},aiAutoReplyPolicyByAccountId:{}};
 assert.equal(getAutoReplySendError(settings,[inbound,reply],reply,'in'),null);
 for(const key of ['reply:out','runtime:chat:in'])assert.equal(getAutoReplySendError({...settings,aiTaskDismissedIds:[key]},[inbound,reply],reply,'in'),'本次自动回复已停止');
});

test("hasRealAiKey rejects mock / missing-key configs", () => {
  assert.equal(hasRealAiKey({ aiProvider: "mock" }), false);
  assert.equal(hasRealAiKey({ aiProvider: "openai", openaiKey: "   " }), false);
  assert.equal(
    hasRealAiKey({ aiProvider: "custom", customAiBaseUrl: "", customAiKey: "x" }),
    false
  );
  assert.equal(hasRealAiKey({ aiProvider: "groq", groqKey: "" }), false);
});

for(const provider of ['custom','gemini','ollama'])test(`${provider} generation honors cancellation instead of returning a fallback reply`,async(t)=>{
 const controller=new AbortController();let seen;
 t.mock.method(globalThis,'fetch',async(_url,options)=>{seen=options.signal;return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true}));});
 const settings={aiProvider:provider,aiModel:'test',geminiKey:'key',customAiKey:'key',customAiBaseUrl:'https://example.invalid',customAiModel:'test',ollamaUrl:'http://127.0.0.1:11434'};
 const running=generateSuggestions(undefined,[],settings,{auto:true,signal:controller.signal});controller.abort();await assert.rejects(running,/Aborted/);assert.equal(seen.aborted,true);
});

test('temporary model errors are retryable while invalid credentials are not',async(t)=>{
 let status=503;t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({error:{message:'request failed'}}),{status}));
 const settings={aiProvider:'custom',customAiKey:'key',customAiBaseUrl:'https://example.invalid',customAiModel:'test'};
 assert.equal((await generateSuggestions(undefined,[],settings,{auto:true})).retryable,true);status=401;assert.equal((await generateSuggestions(undefined,[],settings,{auto:true})).retryable,false);
});

test("hasRealAiKey accepts configured real providers", () => {
  assert.equal(hasRealAiKey({ aiProvider: "openai", openaiKey: "sk-x" }), true);
  assert.equal(hasRealAiKey({ aiProvider: "groq", groqKey: "gsk-x" }), true);
  assert.equal(
    hasRealAiKey({ aiProvider: "ollama", ollamaUrl: "http://127.0.0.1:11434" }),
    true
  );
  assert.equal(
    hasRealAiKey({
      aiProvider: "custom",
      customAiBaseUrl: "https://api.openai.com/v1",
      customAiKey: "sk-x",
    }),
    true
  );
});

test("account identity overrides the default and empty values inherit", () => {
  const settings = {
    aiSystemPrompt: "默认身份",
    aiSystemPromptByAccountId: {
      personal: "个人身份",
      empty: "   ",
    },
  };
  assert.equal(resolveAiSystemPrompt(settings, "personal"), "个人身份");
  assert.equal(resolveAiSystemPrompt(settings, "empty"), "默认身份");
  assert.equal(resolveAiSystemPrompt(settings, "unknown"), "默认身份");
  assert.equal(resolveAiSystemPrompt(settings), "默认身份");
});

test("auto reply safety blocks sensitive or commitment-heavy messages", () => {
  assert.match(getAutoReplyBlockReason("你们这款多少钱？"), /价格/);
  assert.match(getAutoReplyBlockReason("Please process my refund"), /付款|合同|法律/);
  assert.match(getAutoReplyBlockReason("验证码是 123456"), /账号|支付/);
  assert.equal(getAutoReplyBlockReason("你好，最近怎么样？"), null);
  assert.match(getAutoReplyOutputBlockReason("We guarantee it will arrive"), /承诺/);
  assert.equal(
    getAutoReplyOutputBlockReason("Thanks, I will check and get back to you."),
    null
  );
});

test("account auto-reply policy inherits defaults and normalizes overrides", () => {
  const defaultPolicy = {
    activeStart: "09:00",
    activeEnd: "18:00",
    takeoverMinutes: 45,
  };
  const overrides = {
    personal: {
      activeStart: "22:00",
      activeEnd: "06:00",
      takeoverMinutes: 15,
    },
  };
  assert.deepEqual(
    resolveAutoReplyPolicy(defaultPolicy, overrides, "unknown"),
    defaultPolicy
  );
  assert.deepEqual(
    resolveAutoReplyPolicy(defaultPolicy, overrides, "personal"),
    overrides.personal
  );
  assert.deepEqual(
    normalizeAutoReplyPolicy({
      activeStart: "99:00",
      activeEnd: "18:00",
      takeoverMinutes: 9999,
      allowPricing: "yes",
    }),
    {
      ...DEFAULT_AUTO_REPLY_POLICY,
      activeEnd: "18:00",
      takeoverMinutes: 1440,
    }
  );
});

test("active hours support daytime, overnight, and all-day policies", () => {
  const daytime = { ...DEFAULT_AUTO_REPLY_POLICY, activeStart: "09:00", activeEnd: "18:00" };
  assert.equal(isWithinAutoReplyHours(daytime, new Date(2026, 0, 1, 9, 0)), true);
  assert.equal(isWithinAutoReplyHours(daytime, new Date(2026, 0, 1, 18, 0)), false);

  const overnight = { ...daytime, activeStart: "22:00", activeEnd: "06:00" };
  assert.equal(isWithinAutoReplyHours(overnight, new Date(2026, 0, 1, 23, 0)), true);
  assert.equal(isWithinAutoReplyHours(overnight, new Date(2026, 0, 2, 5, 59)), true);
  assert.equal(isWithinAutoReplyHours(overnight, new Date(2026, 0, 2, 12, 0)), false);
  assert.equal(
    isWithinAutoReplyHours(DEFAULT_AUTO_REPLY_POLICY, new Date(2026, 0, 2, 12, 0)),
    true
  );
});

test("legacy pricing overrides cannot bypass current safety boundaries", () => {
  const now = new Date(2026, 0, 1, 10, 0).getTime();
  const pricingMessage = {
    direction: "in",
    body: "这款价格是多少？",
    sentAt: new Date(now - 1000).toISOString(),
  };
  assert.equal(evaluateAutoReplyDecision([], pricingMessage, now).allow, false);
  assert.equal(
    evaluateAutoReplyDecision([], pricingMessage, now, {
      ...DEFAULT_AUTO_REPLY_POLICY,
      allowPricing: true,
    }).allow,
    false
  );
  assert.match(
    getAutoReplyOutputBlockReason("The price is $10.", { allowPricing: true }),
    /价格/
  );
  assert.match(
    getAutoReplyOutputBlockReason("We guarantee this price.", {
      allowPricing: true,
    }),
    /价格|承诺/
  );
  assert.match(
    getAutoReplyOutputBlockReason("Please pay now.", { allowPricing: true }),
    /付款|合同|法律/
  );
});

test("policy controls active hours and manual takeover duration", () => {
  const tenOClock = new Date(2026, 0, 1, 10, 0).getTime();
  const inbound = {
    id: "in-2",
    direction: "in",
    body: "你好",
    sentAt: new Date(tenOClock - 1000).toISOString(),
  };
  const outside = evaluateAutoReplyDecision([], inbound, tenOClock, {
    ...DEFAULT_AUTO_REPLY_POLICY,
    activeStart: "11:00",
    activeEnd: "18:00",
  });
  assert.equal(outside.kind, "outside_hours");

  const manual = {
    id: "manual",
    direction: "out",
    sentAt: new Date(tenOClock - 4 * 60_000).toISOString(),
  };
  assert.equal(
    evaluateAutoReplyDecision([manual, inbound], inbound, tenOClock, {
      ...DEFAULT_AUTO_REPLY_POLICY,
      takeoverMinutes: 3,
    }).allow,
    true
  );
  assert.equal(
    evaluateAutoReplyDecision([manual, inbound], inbound, tenOClock, {
      ...DEFAULT_AUTO_REPLY_POLICY,
      takeoverMinutes: 5,
    }).kind,
    "manual_takeover"
  );
});

test("consecutive inbound messages keep only the latest item per chat", () => {
  const latest = latestMessagesPerChat([
    { id: "a1", chatId: "a", sentAt: "2026-01-01T00:00:00Z" },
    { id: "b1", chatId: "b", sentAt: "2026-01-01T00:01:00Z" },
    { id: "a2", chatId: "a", sentAt: "2026-01-01T00:02:00Z" },
  ]);
  assert.deepEqual(latest.map((message) => message.id), ["a2", "b1"]);
});

test("manual reply pauses automation for the configured duration across conversation turns", () => {
  const manual = {
    id: "manual-1",
    direction: "out",
    systemKind: "",
    sentAt: "2026-01-01T00:05:00.000Z",
  };
  const inbound = {
    id: "in-2",
    direction: "in",
    sentAt: "2026-01-01T00:06:00.000Z",
  };
  assert.equal(
    getRecentManualTakeover(
      [
        { direction: "in", sentAt: "2026-01-01T00:00:00.000Z" },
        manual,
        inbound,
      ],
      inbound,
      Date.parse("2026-01-01T00:10:00.000Z"),
      30 * 60_000
    )?.id,
    "manual-1"
  );
  const next={...inbound,id:'in-3',sentAt:'2026-01-01T00:07:00.000Z'};
  assert.equal(getRecentManualTakeover([manual,inbound,next],next,Date.parse('2026-01-01T00:10:00.000Z'),30*60_000)?.id,'manual-1');
  assert.equal(getRecentManualTakeover([{...manual,deliveryStatus:'queued'},inbound],inbound,Date.parse('2026-01-01T00:10:00.000Z'),30*60_000)?.id,'manual-1');
  assert.equal(
    getRecentManualTakeover(
      [manual, inbound],
      inbound,
      Date.parse("2026-01-01T01:00:00.000Z")
    ),
    null
  );
});

test('ordinary social words do not trigger financial or pricing rules, while explicit risks remain blocked',()=>{
 for(const text of ['I will return from church tomorrow.','I like your costume.','J’aime les avocats.','We sang in the choir.','好的，谢谢'])assert.equal(getAutoReplyBlockReason(text),null,text);
 for(const text of ['Please return my order','I need a refund','Call my lawyer','Je dois consulter un avocat','What is the price?','验证码是 123456'])assert.ok(getAutoReplyBlockReason(text),text);
});

test("generateSuggestions mock mode returns 3 suggestions in Chinese for zh cue", async () => {
  const result = await generateSuggestions(
    { name: "张先生", phone: "+8613800000000", tags: [], stage: "new" },
    [
      {
        id: "m1",
        chatId: "c",
        direction: "in",
        body: "你们这款多少钱？能寄样品吗",
        sentAt: "2026-01-01T00:00:00Z",
      },
    ],
    { aiProvider: "mock" }
  );
  assert.equal(result.source, "mock");
  assert.equal(result.fallback, false);
  assert.equal(result.suggestions.length, 3);
  for (const s of result.suggestions) {
    assert.ok(s.text.length > 0);
    assert.ok(/[\u4e00-\u9fff]/.test(s.text), "expected Chinese suggestion");
  }
});

test("generateSuggestions mock mode returns English for english cue", async () => {
  const result = await generateSuggestions(
    { name: "Alice", phone: "+1...", tags: [], stage: "new" },
    [
      {
        id: "m1",
        chatId: "c",
        direction: "in",
        body: "What is your MOQ and price?",
        sentAt: "2026-01-01T00:00:00Z",
      },
    ],
    { aiProvider: "mock" }
  );
  assert.equal(result.suggestions.length, 3);
  assert.ok(
    result.suggestions.every((s) => /[A-Za-z]/.test(s.text)),
    "expected English suggestions"
  );
});

for (const provider of ["custom", "gemini", "ollama"]) {
  test(`${provider} receives conversational defaults, sender examples and account overrides in manual and auto modes`, async (t) => {
    let request;
    let replyCount = 3;
    t.mock.method(globalThis, "fetch", async (_url, options) => {
      request = JSON.parse(options.body);
      const content = JSON.stringify(["D'accord.", "Bien reçu, merci.", "Merci pour le document."].slice(0, replyCount).map(text => ({ text, tone: "simple" })));
      return new Response(JSON.stringify(provider === "gemini"
        ? { candidates: [{ content: { parts: [{ text: content }] } }] }
        : provider === "ollama" ? { message: { content } }
        : { choices: [{ message: { content } }] }), { status: 200 });
    });
    const settings = {
      aiProvider: provider, aiModel: "test-model", geminiKey: "test-key",
      customAiBaseUrl: "https://example.invalid/v1", customAiKey: "test-key", customAiModel: "test-model",
      ollamaUrl: "http://127.0.0.1:11434",
    };
    const contact = { name: "Alice", accountId: "personal", stage: "won", tags: [] };
    const recent = [
      { id: "out", direction: "out", body: "Salut, ça marche !", sentAt: "2026-01-01T00:00:00Z" },
      { id: "in", direction: "in", body: "Je t'ai envoyé le document.", sentAt: "2026-01-01T00:01:00Z" },
    ];
    for (const mode of ["manual", "account", "auto", "account-auto", "single"]) {
      const auto = mode === "auto" || mode === "account-auto";
      const single=mode==="single";
      const accountProfile = mode === "account" || mode === "account-auto";
      replyCount = auto||single ? 1 : 3;
      const result = await generateSuggestions(contact, recent, accountProfile ? {
        ...settings, aiSystemPrompt: "GLOBAL PROFILE",
        aiSystemPromptByAccountId: { personal: "Réponds en français avec un ton formel." },
      } : settings, { auto,count:single?1:undefined });
      assert.equal(result.fallback, false);
      assert.equal(result.source, provider);
      assert.equal(result.suggestions.length, replyCount);
      const system = provider === "gemini" ? request.systemInstruction.parts[0].text : request.messages[0].content;
      const user = provider === "gemini" ? request.contents[0].parts[0].text : request.messages[1].content;
      assert.match(system, /Me messages/);
      assert.match(system, /Do not recap/);
      assert.match(system, /Do not invent facts/);
      assert.match(system, provider === "ollama" ? /Use the other person's language/ : /Use the customer's language/);
      assert.match(system, /Do not assume a customer-service role/);
      assert.match(system, /do not by themselves mean the conversation has ended/);
      assert.match(system, /When the user's profile calls for proactive conversation/);
      assert.match(system, /respect an explicit wish to stop/);
      assert.doesNotMatch(system, /upsell|advance the deal/);
      assert.match(system, new RegExp(`exactly ${replyCount} object`));
      assert.ok(user.includes(`${JSON.stringify("Me")}: ${JSON.stringify("Salut, ça marche !")}`));
      const incomingSpeaker = provider === "ollama" ? "Other person" : "Customer";
      assert.ok(user.includes(`${JSON.stringify(incomingSpeaker)}: ${JSON.stringify("Je t'ai envoyé le document.")}`));
      if (auto) assert.match(system, /DIRECTLY to the other person as an AI assistant/);
      else if(!single)assert.match(system, /not three paraphrases/);
      if(single){assert.doesNotMatch(system,/DIRECTLY to the other person/);assert.equal(provider==='gemini'?request.generationConfig.maxOutputTokens:provider==='ollama'?request.options.num_predict:request.max_tokens,512);}
      if (accountProfile) {
        assert.match(system, /overrides the general defaults/);
        assert.ok(system.includes("Réponds en français avec un ton formel."));
        assert.doesNotMatch(system, /GLOBAL PROFILE/);
      }
    }
  });
}

test("French and other business languages trigger conservative safety guards", () => {
  for (const text of ["Je souhaite un remboursement", "Quel est le prix ?", "Mon mot de passe", "Quiero un reembolso", "Quero um reembolso", "Ich brauche eine Rückerstattung"]) assert.ok(getAutoReplyBlockReason(text), text);
  for (const text of ["Je vous garantis la livraison demain", "Te prometo la entrega", "Eu garanto a entrega", "Ich verspreche die Lieferung"]) assert.ok(getAutoReplyOutputBlockReason(text), text);
  assert.equal(getAutoReplyBlockReason("Bonjour, comment allez-vous ?"), null);
});
test("manual reply after inbound takes over before AI generation completes", () => {
  const now = Date.now();
  const inbound = { id: "in", direction: "in", body: "hello", sentAt: new Date(now - 2000).toISOString() };
  const manual = { id: "manual", direction: "out", body: "hello", sentAt: new Date(now - 1000).toISOString() };
  assert.equal(evaluateAutoReplyDecision([inbound, manual], inbound, now).kind, "manual_takeover");
});

 test("manual pause values survive global and account normalization",()=>{for(const takeoverMinutes of [1,15,30,45,60,1440]){assert.equal(normalizeAutoReplyPolicy({takeoverMinutes}).takeoverMinutes,takeoverMinutes);assert.equal(resolveAutoReplyPolicy({}, {account:{takeoverMinutes}},"account").takeoverMinutes,takeoverMinutes);}assert.equal(normalizeAutoReplyPolicy({}).takeoverMinutes,1);});
