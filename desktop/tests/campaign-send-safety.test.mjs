import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const storageRows=new Map();globalThis.localStorage={getItem:k=>storageRows.get(k)||null,setItem:(k,v)=>storageRows.set(k,v),removeItem:k=>storageRows.delete(k)};

const mocks = {
  react: "export const useRef=current=>({current});export const useEffect=fn=>{globalThis.campaignCleanup=fn();};",
  "@/store/appStore": "export const useAppStore={getState:()=>globalThis.campaignState,subscribe:fn=>{globalThis.campaignSubscribe=fn;return()=>delete globalThis.campaignSubscribe;}};export const flushPersist=async()=>globalThis.campaignPersist?.();",
  "@/lib/baileys": `export const baileysStatus=async()=>({connection:'connected'});
    export const baileysSend=(...args)=>globalThis.campaignSend(...args);
    export const baileysSendImage=baileysSend,baileysSendSticker=baileysSend,baileysSendDocument=baileysSend,baileysSendVoice=baileysSend,baileysSendVideo=baileysSend;`,
  "@/lib/bridge": "export const isTauri=()=>true;export const bridgeInvoke=(...args)=>globalThis.campaignBridge?.(...args);export const getBridgeStatus=async()=>({connected:true});",
  "@/lib/mediaCache": "export const readMediaCache=async()=>globalThis.campaignMedia;export const cacheMediaBlob=async()=>{};",
  "@/i18n": "export const translateCurrent=key=>key;",
};
const result = await build({
  stdin: { contents: `export {CampaignRunner} from './src/components/bridge/CampaignRunner.tsx';
    export {setAppLockActive} from './src/lib/appLockRuntime.ts';
    export {setVoiceRecordingActive,clearVoiceRecordingActive} from './src/lib/composerActivity.ts';
    export {withSendGate} from './src/channels/sendGate.ts';export {clearRateLimitState,globalSendReadyAt,recordSend} from './src/channels/rateLimit.ts';`, resolveDir: fileURLToPath(new URL("../", import.meta.url)) },
  bundle: true, format: "esm", platform: "browser", write: false,
  alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
  plugins: [{ name: "campaign-io", setup(b) {
    b.onResolve({ filter: /.*/ }, a => mocks[a.path] ? { path: a.path, namespace: "mock" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "mock" }, a => ({ contents: mocks[a.path] }));
  } }],
});
const { CampaignRunner, setAppLockActive, setVoiceRecordingActive, clearVoiceRecordingActive, withSendGate, clearRateLimitState, globalSendReadyAt, recordSend } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text+'\n//# sourceURL=campaign-safety-test.js').toString("base64"));
const settle = () => new Promise(setImmediate);

test('a matching late receipt updates broadcast history without resending or adopting another account receipt',async()=>{
  const env=setup();try{
    const campaign=env.get().broadcastCampaigns[0];campaign.status='paused';
    Object.assign(campaign.items[0],{status:'failed',messageId:'late',error:'unknown',deliveryUncertain:true});
    const late={id:'late',direction:'out',accountId:'wa-b',deliveryStatus:'delivered',sentAt:new Date().toISOString()};
    env.set({messages:[late]});
    CampaignRunner();await settle();assert.equal(env.get().broadcastCampaigns[0].items[0].status,'failed');
    env.set({messages:[{...late,accountId:'wa-a'}]});await env.tick();await settle();
    const item=env.get().broadcastCampaigns[0].items[0];
    assert.equal(item.status,'sent');assert.equal(item.error,undefined);assert.equal(item.deliveryUncertain,false);
    assert.equal(env.sends.length,0);
  }finally{env.cleanup();}
});

test('a broadcast leaves recipients pending while locked and continues after unlock', async () => {
  const env = setup();
  try {
    setAppLockActive(true);
    CampaignRunner(); await settle();
    assert.equal(env.sends.length,0);
    assert.equal(env.get().messages.length,0);
    setAppLockActive(false);
    await env.tick(); await settle();
    assert.equal(env.sends.length,1);
  } finally { setAppLockActive(false); env.cleanup(); }
});

for (const kind of ['text','image']) test(`${kind}: locking during preparation keeps the recipient pending and resends only after unlock`, async () => {
  const env = setup(kind);
  const actualNow = Date.now;
  let now = actualNow(), writes = 0;
  Date.now = () => now;
  try {
    globalThis.campaignPersist = () => { if (++writes === (kind === 'text' ? 1 : 2)) setAppLockActive(true); };
    CampaignRunner(); await settle();
    assert.equal(env.sends.length,0);
    assert.equal(env.get().broadcastCampaigns[0].status,'running');
    assert.equal(env.get().broadcastCampaigns[0].items[0].status,'pending');
    assert.equal(env.get().messages[0].deliveryStatus,'pending');
    setAppLockActive(false);
    now += 60_000;
    await env.tick(); await settle();
    assert.equal(env.sends.length,1);
    assert.equal(env.get().messages.length,1);
  } finally { Date.now = actualNow; setAppLockActive(false); env.cleanup(); }
});

test('a queued broadcast does not send from a stale account after the recipient starts a conversation elsewhere', async () => {
  const env = setup();
  try {
    const contact = {id:'customer',phone:'+12025550100',accountId:'wa-b'};
    env.set({contacts:[contact],chats:[{id:'chat-on-b',contactId:contact.id,accountId:'wa-b',hasMessageHistory:true,lastMessageDirection:'in',updatedAt:new Date().toISOString()}]});
    CampaignRunner(); await settle();
    assert.equal(env.sends.length,0);
    assert.equal(env.get().broadcastCampaigns[0].items[0].errorCode,'account_changed');
  } finally { env.cleanup(); }
});

test("a saved broadcast blocks a default-account send when history becomes unclear at the final gate", async () => {
  const env = setup();
  try {
    globalThis.campaignPersist = () => {
      env.set({ contacts: [{ id: "orphan", phone: "+12025550100", lastMessageAt: new Date().toISOString() }] });
    };
    CampaignRunner();
    await settle();
    assert.equal(env.sends.length, 0);
    assert.equal(env.get().broadcastCampaigns[0].items[0].errorCode, "account_changed");
  } finally { env.cleanup(); }
});

test("creating an empty chat for a confirmed first contact does not block the final send gate", async () => {
  const env = setup();
  try {
    const contact = { id: "customer", phone: "+12025550100" };
    env.set({ contacts: [contact] });
    env.get().ensureChatForContact = () => {
      env.set({ chats: [{ id: "bridge-chat-customer-wa-a", contactId: contact.id, accountId: "wa-a", hasMessageHistory: false }] });
      return "bridge-chat-customer-wa-a";
    };
    CampaignRunner();
    await settle();
    assert.equal(env.sends.length, 1);
    assert.equal(env.get().broadcastCampaigns[0].items[0].status, "sent");
  } finally { env.cleanup(); }
});

test('campaign waits for shared cooldown, then skips only the account with its own cooldown', async () => {
  const env = setup('image');
  const actualNow = Date.now;
  let now = actualNow();
  Date.now = () => now;
  try {
    const state = env.get();
    Object.assign(state.settings, {rateLimitEnabled:true,globalMinGapSec:2,rateMinIntervalSec:60});
    state.settings.waAccounts.push({id:'wa-b',status:'connected'});
    state.broadcastCampaigns[0].items.push({id:'second',status:'pending',contactId:'other',accountId:'wa-b',phoneE164:'+12025550101',bodyRendered:'other'});
    recordSend('+12025550100',undefined,'wa-a',{minIntervalSec:60});
    CampaignRunner(); await settle();
    assert.equal(env.sends.length,0);
    now += 21_000;
    await env.tick(); await settle();
    const blocked = env.get().broadcastCampaigns[0].items[0];
    assert.equal(blocked.errorCode,'rate_limited',JSON.stringify(blocked));
    await env.tick(); await settle();
    assert.equal(env.sends.length,1,JSON.stringify(env.get().broadcastCampaigns[0].items));
    assert.deepEqual(env.get().broadcastCampaigns[0].items.map(item=>item.status),['pending','sent']);
  } finally { Date.now = actualNow; env.cleanup(); }
});

test("an offline account keeps its recipient pending while another account sends its own item", async () => {
  const env = setup();
  try {
    const state = env.get();
    state.settings.waAccounts.push({id:"wa-b",status:"disconnected"});
    const campaign = state.broadcastCampaigns[0];
    campaign.items.unshift({id:"offline",status:"pending",contactId:"other",accountId:"wa-b",phoneE164:"+12025550101",bodyRendered:"offline"});
    CampaignRunner();
    await settle();
    assert.equal(env.sends.length,1);
    assert.equal(env.get().broadcastCampaigns[0].items[0].status,"pending");
    assert.equal(env.get().broadcastCampaigns[0].items[1].status,"sent");
    assert.equal(env.get().broadcastCampaigns[0].status,"running");
  } finally { env.cleanup(); }
});

test('a random version sends its frozen media and caption', async () => {
  const env = setup('image');
  try {
    const campaign = env.get().broadcastCampaigns[0];
    campaign.variants = [{ id: 'a', template: 'Unused', media: [{ id: 'unused', kind: 'video', mime: 'video/mp4' }] },
      { id: 'b', template: 'Chosen', media: campaign.media }];
    campaign.media = undefined;
    Object.assign(campaign.items[0], { variantId: 'b', mediaId: 'media', bodyRendered: 'Chosen caption' });
    CampaignRunner(); await settle();
    assert.equal(env.sends.length, 1);
    assert.ok(JSON.stringify(env.sends[0]).includes('Chosen caption'));
    assert.equal(env.get().broadcastCampaigns[0].items[0].status, 'sent');
  } finally { env.cleanup(); }
});

test('a broken version attachment pauses before either text or media can leave', async () => {
  const env = setup('text');
  try {
    const campaign = env.get().broadcastCampaigns[0];
    campaign.variants = [{ id: 'a', template: 'Hello', media: [{ id: 'expected', kind: 'image', mime: 'image/png' }] }];
    Object.assign(campaign.items[0], { variantId: 'a', mediaId: 'missing' });
    CampaignRunner(); await settle();
    assert.equal(env.sends.length, 0);
    assert.equal(env.get().broadcastCampaigns[0].status, 'paused');
    assert.match(env.get().broadcastCampaigns[0].items[0].error, /附件/);
    assert.equal(env.get().messages.length, 0);
  } finally { env.cleanup(); }
});

function setup(kind = "text") {
  clearRateLimitState();
  const originals = { window: globalThis.window, FileReader: globalThis.FileReader, fetch: globalThis.fetch, setTimeout: globalThis.setTimeout };
  let tick;
  const sends = [];
  globalThis.window = { setInterval: fn => { tick = fn; return 1; }, clearInterval() {} };
  globalThis.fetch = async () => { throw Error("data URL fetch forbidden by production CSP"); };
  globalThis.setTimeout = (fn, ms, ...args) => ms >= 5000 ? (queueMicrotask(() => fn(...args)), 0) : originals.setTimeout(fn, ms, ...args);
  globalThis.FileReader = class {
    readAsDataURL(file) { file.arrayBuffer().then(bytes => { this.result = `data:${file.type};base64,${Buffer.from(bytes).toString("base64")}`; this.onload(); }); }
  };
  globalThis.campaignMedia = `data:${kind === "image" ? "image/png" : kind === "voice" ? "audio/ogg" : "application/pdf"};base64,Zml4dHVyZQ==`;
  globalThis.campaignSend = async (...args) => { sends.push(args); return { ok: true, id: "protocol", jid: "12025550100@s.whatsapp.net" }; };
  let state = { hydrated: true, uiReady: true, chats: [], contacts: [], messages: [], baileysUi: { connection: "connected" },
    settings: { sendChannel: "baileys", waAccounts: [{ id: "wa-a", status: "connected" }], liveBaileysAccountId: "wa-a", rateLimitEnabled: false, blockSendWhenOverheated: false },
    broadcastCampaigns: [{ id: "campaign", accountId: "wa-a", status: "running", extraGapSec: 5,
      media: kind === "text" ? undefined : [{ id: "media", kind: kind === "voice" ? "audio" : kind, mime: kind === "image" ? "image/png" : kind === "voice" ? "audio/ogg" : "application/pdf", ...(kind === "voice" ? { voiceNote: true } : {}) }],
      items: [{ id: "item", status: "pending", contactId: "customer", phoneE164: "+12025550100", bodyRendered: kind === "voice" ? "" : "hello" }] }],
  };
  const set = patch => {
    const previous = state;
    state = { ...state, ...patch };
    globalThis.campaignState = state;
    globalThis.campaignSubscribe?.(state, previous);
  };
  Object.assign(state, {
    ensureChatForContact: () => "chat", setBaileysLoginOpen() {}, pushToast() {},
    enqueueOutgoingMessage(input) { const id = `out-${state.messages.length}`; set({ messages: [...state.messages, { ...input, id, direction: "out", sentAt: new Date().toISOString() }] }); return id; },
    patchMessage(id, patch) { state.updateMessageDelivery(id, patch); },
    updateMessageDelivery(id, patch) { set({ messages: state.messages.map(m => m.id === id ? { ...m, ...patch } : m) }); },
    patchBroadcastItem(_id, itemId, patch) { set({ broadcastCampaigns: state.broadcastCampaigns.map(c => ({ ...c, items: c.items.map(i => i.id === itemId ? { ...i, ...patch } : i) })) }); },
    pauseBroadcastCampaign() { if (state.broadcastCampaigns[0].status === "running") state.changeStatus("paused"); },
    changeStatus(status) { set({ broadcastCampaigns: state.broadcastCampaigns.map(c => ({ ...c, status })) }); },
    completeBroadcastCampaignIfIdle() {},
  });
  globalThis.campaignState = state;
  return { sends, set, get: () => state, tick: () => tick(), cleanup() {
    globalThis.campaignCleanup?.();
    Object.assign(globalThis, originals);
    for (const key of ["campaignState", "campaignCleanup", "campaignMedia", "campaignSend", "campaignPersist", "campaignBridge", "campaignSubscribe"]) delete globalThis[key];
  } };
}

function androidSetup() {
  const env = setup();
  const state = env.get();
  const campaign = state.broadcastCampaigns[0];
  Object.assign(campaign, { channelId: "android_bridge", accountId: "phone-a" });
  campaign.items.push({ id: "second", status: "pending", contactId: "customer-2", phoneE164: "+12025550101", bodyRendered: "next" });
  env.set({ bridge: { connected: true, deviceId: "phone-a" }, selectedPhoneId: "phone-b", settings: { ...state.settings, sendChannel: "android_bridge" } });
  return env;
}

test("Android campaign sends sequentially on the bound phone after a confirmed send and the configured gap", async () => {
  const env = androidSetup();
  const previousTimer = globalThis.setTimeout;
  const previousNow = Date.now;
  const previousRandom = Math.random;
  env.get().broadcastCampaigns[0].extraGapMaxSec = 20;
  Object.assign(env.get().settings, { rateMinIntervalSec: 20, rateJitterSec: 2 });
  const startedAt = Date.now();
  Math.random = () => 0.99;
  let now = startedAt;
  let gap;
  Date.now = () => now;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 20_000) { gap = { finish: fn, ms }; return 0; }
    return previousTimer(fn, ms, ...args);
  };
  globalThis.campaignBridge = async (command, input) => {
    assert.equal(command, "type_and_send");
    assert.equal(input.deviceId, "phone-a");
    assert.equal(input.confirmSent, true);
    env.sends.push(input.phoneE164);
    return { status: "phone_sent", delivered: false };
  };
  try {
    CampaignRunner(); await settle();
    assert.deepEqual(env.sends, ["+12025550100"]);
    assert.ok(gap.ms >= 20_000);
    await env.tick(); await settle();
    assert.equal(env.sends.length, 1);
    const readyAt = Math.ceil(globalSendReadyAt(20));
    assert.ok(readyAt > now + gap.ms, "the shared cooldown includes jitter");
    now += gap.ms;
    gap.finish(); await settle();
    await env.tick(); await settle();
    assert.equal(env.sends.length, 1);
    now = readyAt;
    await env.tick(); await settle();
    assert.equal(env.sends.length, 1, "the bound phone still has its account cooldown");
    now = startedAt + 22_000;
    await env.tick(); await settle();
    assert.deepEqual(env.sends, ["+12025550100", "+12025550101"]);
  } finally { Math.random = previousRandom; Date.now = previousNow; env.cleanup(); }
});

test("a click-only result pauses Android and is never requeued by reconnect", async () => {
  const env = androidSetup();
  globalThis.campaignBridge = async () => { env.sends.push(true); return { status: "clicked" }; };
  try {
    CampaignRunner(); await settle();
    assert.equal(env.get().broadcastCampaigns[0].status, "paused");
    assert.equal(env.get().broadcastCampaigns[0].items[0].deliveryUncertain, true);
    assert.equal(env.get().broadcastCampaigns[0].items[0].status, "failed");
    env.set({ bridge: { connected: false } });
    env.set({ bridge: { connected: true, deviceId: "phone-a" } });
    await env.tick(); await settle();
    assert.equal(env.sends.length, 1);
    assert.equal(env.get().broadcastCampaigns[0].items[1].status, "pending");
  } finally { env.cleanup(); }
});

test("Android disconnect while persisting pauses before transport, even if it reconnects immediately", async () => {
  const env = androidSetup();
  globalThis.campaignBridge = async () => { env.sends.push(true); return { status: "phone_sent" }; };
  globalThis.campaignPersist = () => {
    env.set({ bridge: { connected: false } });
    env.set({ bridge: { connected: true, deviceId: "phone-a" } });
  };
  try {
    CampaignRunner(); await settle();
    assert.equal(env.get().broadcastCampaigns[0].status, "paused");
    assert.equal(env.get().broadcastCampaigns[0].items[0].status, "pending");
    assert.equal(env.sends.length, 0);
  } finally { env.cleanup(); }
});

test("Android disconnect after dispatch leaves the current recipient for review and preserves the rest", async () => {
  const env = androidSetup();
  let dropReceipt;
  globalThis.campaignBridge = async () => {
    env.sends.push(true);
    return new Promise((_resolve, reject) => { dropReceipt = reject; });
  };
  try {
    CampaignRunner(); await settle();
    env.set({ bridge: { connected: false } });
    assert.equal(env.get().broadcastCampaigns[0].status, "paused");
    dropReceipt(new Error("disconnected")); await settle();
    env.set({ bridge: { connected: true, deviceId: "phone-a" } });
    await env.tick(); await settle();
    const items = env.get().broadcastCampaigns[0].items;
    assert.equal(items[0].deliveryUncertain, true);
    assert.equal(items[0].status, "failed");
    assert.equal(items[1].status, "pending");
    assert.equal(env.sends.length, 1);
  } finally { env.cleanup(); }
});

for (const kind of ["text", "image", "document", "voice"]) {
  test(`${kind}: a definite send failure pauses before the next recipient`, async () => {
    const env = setup(kind);
    try {
      env.get().broadcastCampaigns[0].items.push({id:'second',status:'pending',contactId:'customer-2',phoneE164:'+12025550101',bodyRendered:'hello'});
      let attempts = 0;
      globalThis.campaignSend = async () => { attempts++; throw Error('recipient rejected'); };
      CampaignRunner(); await settle();
      assert.equal(attempts, 1); assert.equal(env.get().broadcastCampaigns[0].status, 'paused');
      await env.tick(); await settle(); assert.equal(attempts, 1);
      assert.equal(env.get().broadcastCampaigns[0].items[1].status, 'pending');
    } finally { env.cleanup(); }
  });

  test(`${kind}: a failed write-ahead save blocks all transmission`, async () => {
    const env = setup(kind);
    try {
      globalThis.campaignPersist = () => { throw Error('disk full'); };
      CampaignRunner(); await settle();
      assert.equal(env.sends.length, 0); assert.equal(env.get().broadcastCampaigns[0].status, 'paused');
      assert.match(env.get().broadcastCampaigns[0].items[0].error, /disk full/);
    } finally { env.cleanup(); }
  });

  test(`${kind}: gate cooldown keeps the first recipient pending without sending or skipping`, async () => {
    const env = setup(kind);
    try {
      await withSendGate({accountId:'other'}, {rateLimitEnabled:false,blockSendWhenOverheated:false}, async()=>({ok:true}));
      CampaignRunner(); await settle();
      assert.equal(env.sends.length, 0);
      assert.equal(env.get().broadcastCampaigns[0].items[0].status, 'pending');
      assert.equal(env.get().broadcastCampaigns[0].status, 'running');
    } finally { env.cleanup(); }
  });

  test(`${kind}: continuing a campaign skips the delivery-unknown item`, async () => {
    const env = setup(kind);
    try {
      let attempts = 0;
      globalThis.campaignSend = async () => { attempts++; throw Object.assign(Error("发送结果未知"), { deliveryUncertain: true }); };
      CampaignRunner(); await settle();
      assert.equal(attempts, 1);
      assert.equal(env.get().broadcastCampaigns[0].status, "paused");
      assert.equal(env.get().broadcastCampaigns[0].items[0].status, "failed");
      assert.equal(env.get().messages[0].deliveryUncertain, true);
      env.get().changeStatus("running"); await env.tick(); await settle();
      assert.equal(attempts, 1);
    } finally { env.cleanup(); }
  });

  for (const status of ["cancelled", "paused"]) test(`${kind}: ${status} while waiting for the account gate blocks transmission`, async () => {
    const env = setup(kind);
    let release;
    const first = withSendGate({ accountId: "wa-a" }, { rateLimitEnabled: false, blockSendWhenOverheated: false }, () => new Promise(resolve => { release = resolve; }));
    try {
      await settle(); CampaignRunner(); await settle();
      assert.equal(env.sends.length, 0);
      env.get().changeStatus(status);
      release(); await first; await settle();
      assert.equal(env.sends.length, 0);
      assert.equal(env.get().broadcastCampaigns[0].status, status);
      assert.equal(env.get().broadcastCampaigns[0].items[0].status, status === "cancelled" ? "skipped" : "pending");
    } finally { release?.(); await first; env.cleanup(); }
  });

  if (kind !== "text") test(`${kind}: cached media sends successfully when data URL fetch is unavailable`, async () => {
    const env = setup(kind);
    try {
      CampaignRunner(); await settle();
      assert.equal(env.sends.length, 1);
      assert.equal(env.get().broadcastCampaigns[0].items[0].status, "sent");
      assert.equal(env.get().messages[0].systemKind, "broadcast_campaign");
      if (kind === "voice") {
        assert.equal(env.sends[0][2].ptt, true);
        assert.equal(env.sends[0][2].accountId, "wa-a");
        assert.equal(env.get().messages[0].mediaType, "audio");
        assert.equal(env.get().messages[0].mediaPtt, true);
      }
    } finally { env.cleanup(); }
  });
  if (kind !== "text") test(`${kind}: resuming after a cooldown reuses the original outgoing record`,async()=>{
    const env=setup(kind);const realNow=Date.now;let now=realNow();Date.now=()=>now;
    try{
      recordSend('+12025550100',undefined,'wa-a',{minIntervalSec:60});
      now+=21_000;
      CampaignRunner();await settle();assert.equal(env.sends.length,0);assert.equal(env.get().messages.length,1);
      now+=60000;await env.tick();await settle();assert.equal(env.sends.length,1);assert.equal(env.get().messages.length,1);assert.equal(env.get().broadcastCampaigns[0].items[0].status,'sent');
    }finally{Date.now=realNow;env.cleanup();}
  });
  if (kind !== "text") test(`${kind}: failing to save the prepared media record prevents transmission`,async()=>{
    const env=setup(kind);let writes=0;
    try{
      globalThis.campaignPersist=()=>{if(++writes===2)throw Error('media record could not be saved');};
      CampaignRunner();await settle();assert.equal(writes,2);assert.equal(env.sends.length,0);assert.equal(env.get().broadcastCampaigns[0].status,'paused');assert.equal(env.get().messages.length,1);
    }finally{env.cleanup();}
  });
}

test("campaign does not switch the selected chat while a voice recording is active", async () => {
  const env = setup("text");
  const selectedCalls = [];
  const owner = {};
  try {
    env.set({
      selectedChatId: "chat-other",
      chats: [
        { id: "chat-other", contactId: "customer", accountId: "wa-b", hasMessageHistory: false },
        { id: "chat-wa-a", contactId: "customer", accountId: "wa-a", hasMessageHistory: true, lastMessageDirection: "in", updatedAt: new Date().toISOString() },
      ],
      contacts: [{ id: "customer", phone: "+12025550100", accountId: "wa-a" }],
      ensureChatForContact: () => "chat-wa-a",
      setSelectedChat: (...args) => selectedCalls.push(args),
    });
    setVoiceRecordingActive(owner, true);
    CampaignRunner();
    await settle();
    assert.equal(env.sends.length, 1);
    assert.deepEqual(selectedCalls, []);
  } finally {
    clearVoiceRecordingActive();
    env.cleanup();
  }
});
