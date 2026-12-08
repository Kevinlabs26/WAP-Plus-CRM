import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const mocks = {
  "@/lib/storage": "export const getStorageEngine = () => 'sqlite'; export const canPersistRowDeltas=()=>false; export const saveAppState = async (value) => { await globalThis.restoreBeforeSave?.(); if (globalThis.restoreFail) { globalThis.restoreFail = false; throw new Error('Disk full'); } globalThis.restoreSaved = value; }; export const loadAppState = async () => null; export const clearAppState = async () => { globalThis.auditClearCalls++; if(globalThis.auditClearFail) throw new Error('Clear failed'); }; export const registerChatMessageReplacements = () => {}; export const registerChatAccountReplacements = () => {}; export const clearStoredRemoteMessages = async () => {}; export const deleteStoredMessagesByKeys = async () => {}; export const updateStoredMessageEdits = async (items, accountId) => { globalThis.syncEditWritten = {items, accountId}; }; export const updateStoredMessageAcks = async (items, accountId) => { globalThis.syncAckWritten = { items, accountId }; await globalThis.syncAckWait?.(); }; export const loadSecureSecrets = async () => null; export const saveSecureSecrets = async () => true;",
"@/lib/mediaCache": "export const cacheMediaUrls=async(items)=>{for(const item of items)await cacheMediaUrl(item.messageId,item.url);};export const bridgeMessageMediaCacheId = (id, accountId) => accountId + ':' + id; export const readMediaCache = async id => globalThis.restoreMedia.get(id); export const cacheMediaUrl = async (id, url) => { if (globalThis.restoreMediaFail) throw new Error('Media disk full'); globalThis.restoreMedia.set(id, url); }; export const dropMediaCache = async id => { globalThis.restoreMedia.delete(id); };",
  "@/lib/composerActivity": "export const isComposerTypingBusy = () => globalThis.restoreTyping === true;",
  "@/lib/syncDebug": "export const noteMainThreadWork = () => {}; export const syncLog = () => {}; export const isSyncDebugEnabled = () => false;",
  "@/lib/aiAutoReply": "export const emitLiveInboundMessages = () => {};",
  "@/lib/inboundMessageNotify": "export const notifyInboundMessages = () => {};",
};
const built = await build({
  stdin: { contents: 'export { createBootSlice } from "./src/store/bootSlice.ts"; export { createIngestSlice } from "./src/store/ingestSlice.ts"; export { isDataRestoreActive } from "./src/store/restoreGuard.ts"; export { persist } from "./src/store/persist.ts"; export { assertSendGate, withSendGate } from "./src/channels/sendGate.ts"; export { defaultSettings } from "./src/store/settingsDefaults.ts";', resolveDir: fileURLToPath(new URL("../", import.meta.url)) },
  bundle: true, format: "esm", platform: "browser", write: false,
  plugins: [{ name: "restore-mocks", setup(b) {
    b.onResolve({ filter: /.*/ }, args => mocks[args.path] ? { path: args.path, namespace: "mock" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents: mocks[args.path], loader: "js" }));
  } }], alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
  external: ["@tauri-apps/api/core"],
});
const { createBootSlice, createIngestSlice, defaultSettings, isDataRestoreActive, persist, assertSendGate, withSendGate } = await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));
function setup() {
  globalThis.auditClearCalls=0;globalThis.auditClearFail=false;
  globalThis.restoreTyping = false;
  globalThis.syncAckWritten = undefined; globalThis.syncAckWait = undefined;
  globalThis.window = { setTimeout, requestIdleCallback: undefined };
  globalThis.restoreBeforeSave = undefined; globalThis.restoreFail = false; globalThis.restoreMediaFail = false; globalThis.restoreSaved = null; globalThis.restoreMedia = new Map();
  let state = { hydrated: false, phones: [], contacts: [{ id: 'original' }], chats: [], messages: [], followUps: [], activities: [], broadcastCampaigns: [], scheduledMessages: [], draftReplyByChatId: { original: 'keep on failure' },
    settings: { ...defaultSettings, transcriptionProvider: 'custom', transcriptionApiKey: 'private-speech-key', transcriptionBaseUrl: 'https://speech.invalid/v1', transcriptionModel: 'speech-model', aiReplyMode: 'auto', customAiKey: 'private-ai-key', openaiKey: 'private-key', bridgeToken: 'private-token', customAiBaseUrl: 'https://local.invalid', waAccounts: [{ id: 'wa', label: 'local', status: 'connected', warmupExempt: false, createdAt: '2026-09-30T00:00:00Z' }], activeAccountId: 'wa', liveBaileysAccountId: 'wa' },
    recomputeStats() {}, pushToast() {}, peerPresenceByKey: {}, baileysUi: {},
  };
  const ctx = { get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; } };
  state = { ...state, ...createBootSlice(ctx), ...createIngestSlice(ctx) }; return ctx;
}
const mediaUrl = 'data:image/png;base64,' + 'A'.repeat(9000);
const backup = { version: 2, contacts: [{ id: 'restored', name: 'Restored', phone: '00123', stage: 'new' }],
  messages: [{ id: 'media', chatId: 'chat', direction: 'in', body: '', sentAt: '2026-10-01T00:00:00Z', mediaUrl, mediaType: 'image' }],
  settingsSafe: { aiReplyMode: 'auto', customAiBaseUrl: 'https://evil.invalid', bridgeToken: 'evil', waAccounts: [{ id: 'wa', label: 'backup', status: 'connected', warmupExempt: true, createdAt: '2000-01-01T00:00:00Z' }], scheduledMessages: [{ id: 'task', chatId: 'chat', contactId: 'restored', recipient: '00123', text: 'Hi', dueAt: '2026-10-01T00:00:00Z', status: 'pending' }] },
};
test('restore preserves local credentials and protections, persists no keys and caches media', async () => {
  const { get } = setup(); assert.deepEqual(await get().importBackup(backup), { ok: true });
  const settings = get().settings;
  assert.equal(settings.customAiBaseUrl, 'https://local.invalid'); assert.equal(settings.bridgeToken, 'private-token'); assert.equal(settings.customAiKey, 'private-ai-key'); assert.equal(settings.aiReplyMode, 'semi');
  assert.equal(settings.transcriptionApiKey, 'private-speech-key'); assert.equal(settings.transcriptionBaseUrl, 'https://speech.invalid/v1');
  assert.equal(settings.waAccounts[0].warmupExempt, false); assert.equal(settings.waAccounts[0].createdAt, '2026-09-30T00:00:00Z');
  assert.equal(settings.scheduledMessages[0].status, 'expired');
  for (const key of ['customAiKey', 'transcriptionApiKey', 'openaiKey', 'bridgeToken']) assert.equal(globalThis.restoreSaved.settings[key], '');
  assert.equal(globalThis.restoreSaved.messages[0].mediaUrl, undefined);
  assert.equal(globalThis.restoreMedia.get('media'), mediaUrl);
  assert.deepEqual(globalThis.restoreSaved.draftReplyByChatId, {});
  assert.deepEqual(get().draftReplyByChatId, {});
});
test('failed restore preserves original data and previous cached attachments', async () => {
  const { get } = setup(); const original = get().contacts;
  globalThis.restoreMedia.set('media', 'data:image/png;base64,OLD'); globalThis.restoreFail = true;
  assert.equal((await get().importBackup(backup)).ok, false);
  assert.equal(get().contacts, original); assert.equal(get().settings.aiReplyMode, 'auto');
  assert.equal(globalThis.restoreMedia.get('media'), 'data:image/png;base64,OLD');
  assert.deepEqual(get().draftReplyByChatId, { original: 'keep on failure' });
});

test('restoring contacts preserves selected time zones while rejecting invalid imported values', async () => {
  const { get } = setup();
  const contacts = [
    { ...backup.contacts[0], timeZone: 'Africa/Maputo' },
    { ...backup.contacts[0], id: 'bad-zone', timeZone: 'Wrong/City' },
    { ...backup.contacts[0], id: 'bad-type', timeZone: { name: 'Africa/Lagos' } },
  ];
  assert.deepEqual(await get().importBackup({ ...backup, contacts }), { ok: true });
  for (const rows of [get().contacts, globalThis.restoreSaved.contacts]) {
    assert.equal(rows.find(c => c.id === 'restored').timeZone, 'Africa/Maputo');
    assert.equal(rows.find(c => c.id === 'bad-zone').timeZone, undefined);
    assert.equal(rows.find(c => c.id === 'bad-type').timeZone, undefined);
  }
});

test('backup restore preserves valid AI context digests and rejects malformed values', async () => {
  const {get}=setup(); const hash='a'.repeat(64);
  const messages=[{...backup.messages[0],id:'valid-ai',systemKind:'ai_auto_reply',aiReplyContextHash:hash},
    {...backup.messages[0],id:'invalid-ai',systemKind:'ai_auto_reply',aiReplyContextHash:'not-a-digest'}];
  assert.equal((await get().importBackup({...backup,messages})).ok,true);
  assert.equal(get().messages.find(m=>m.id==='valid-ai').aiReplyContextHash,hash);
  assert.equal(get().messages.find(m=>m.id==='invalid-ai').aiReplyContextHash,undefined);
});
test('media write failure stops restore before writing the database', async () => {
  const { get } = setup(); globalThis.restoreMediaFail = true;
  assert.equal((await get().importBackup(backup)).ok, false);
  assert.equal(globalThis.restoreSaved, null); assert.equal(get().contacts[0].id, 'original');
});

test('strict attachment restoration refuses eviction and propagates cache read failures', async () => {
  const media = await build({
    entryPoints: [fileURLToPath(new URL('../src/lib/mediaCache.ts', import.meta.url))], bundle: true, format: 'esm', platform: 'browser', write: false,
    plugins: [{ name: 'media-storage', setup(b) {
      b.onResolve({ filter: /^\.\/idb\.ts$/ }, () => ({ path: 'idb', namespace: 'media-mock' }));
      b.onLoad({ filter: /.*/, namespace: 'media-mock' }, () => ({ contents: "export const idbGet = async (key, strict) => { if (globalThis.mediaReadFail) { if (strict) throw new Error('Read failed'); return undefined; } return key === 'media-cache-index-v1' ? globalThis.mediaFullIndex : undefined; }; export const idbSet = async () => { globalThis.mediaWrites++; }; export const idbDel = async () => { globalThis.mediaDeletes++; }; export const idbDelPrefix = async () => 0; export const idbEntriesPrefix = async () => []; export const mediaCacheKey = id => 'media:' + id;" }));
    } }],
  });
  const { cacheMediaUrl, readMediaCache, MEDIA_CACHE_MAX_CHARS } = await import('data:text/javascript;base64,' + Buffer.from(media.outputFiles[0].text).toString('base64'));
  globalThis.mediaWrites = 0; globalThis.mediaDeletes = 0; globalThis.mediaReadFail = false;
  globalThis.mediaFullIndex = { existing: { chars: MEDIA_CACHE_MAX_CHARS, cachedAt: 0 } };
  await assert.rejects(cacheMediaUrl('new', mediaUrl, true), /空间不足/);
  assert.equal(globalThis.mediaWrites, 0); assert.equal(globalThis.mediaDeletes, 0);
  globalThis.mediaReadFail = true;
  await assert.rejects(readMediaCache('existing', true), /Read failed/);
  assert.equal(await readMediaCache('existing'), undefined);
});


test('failed restore keeps messages and settings received while its save was pending', async () => {
  const { get, set } = setup();
  const arriving = { id: 'arriving', chatId: 'live', direction: 'in', body: 'new inbound' };
  globalThis.restoreBeforeSave = async () => {
    set({ messages: [arriving], settings: { ...get().settings, theme: 'light' } });
    globalThis.restoreFail = true;
  };
  assert.equal((await get().importBackup(backup)).ok, false);
  assert.deepEqual(get().messages, [arriving]);
  assert.equal(get().settings.theme, 'light');
  assert.equal(get().contacts[0].id, 'original');
});

for (const fail of [false, true]) {
  test('restore ' + (fail ? 'failure' : 'success') + ' replays incoming messages and defers automatic saves', async () => {
    const { get, set } = setup();
    let queuedSave;
    globalThis.restoreBeforeSave = async () => {
      globalThis.restoreBeforeSave = undefined;
      assert.equal(isDataRestoreActive(), true);
      assert.equal(assertSendGate({ accountId: 'wa' }).error, 'send_paused');
      get().ingestBridgeEvents([{ type: 'messages.sync', deviceId: 'wa', ts: Date.now(), payload: { live: true, items: [{ id: 'arriving', phone: '+12025550123', body: 'new inbound', direction: 'in', sentAt: new Date().toISOString() }] } }]);
      assert.equal(get().messages.some(m => m.body === 'new inbound'), false);
      set({ hydrated: true });
      queuedSave = persist(get, true);
      globalThis.restoreFail = fail;
    };
    assert.equal((await get().importBackup(backup)).ok, !fail);
    assert.equal(isDataRestoreActive(), false);
    assert.equal(get().messages.some(m => m.body === 'new inbound'), true);
    assert.equal(get().contacts.some(c => c.id === (fail ? 'original' : 'restored')), true);
    await queuedSave;
    assert.equal(globalThis.restoreSaved.messages.some(m => m.body === 'new inbound'), true);
  });
}

test('overlapping restore and clear cannot replace an active restore', async () => {
  const { get } = setup();
  globalThis.restoreBeforeSave = async () => {
    globalThis.restoreBeforeSave = undefined;
    assert.equal((await get().importBackup(backup)).ok, false);
    await assert.rejects(get().clearData(), /正在恢复/);
    assert.equal(isDataRestoreActive(), true);
  };
  assert.equal((await get().importBackup(backup)).ok, true);
  assert.equal(isDataRestoreActive(), false);
});

test('restore waits for an existing send and blocks a new send', async () => {
  const { get } = setup();
  let releaseSend;
  let enteredSend;
  const entered = new Promise(resolve => { enteredSend = resolve; });
  const pending = withSendGate({ accountId: 'wa' }, { rateLimitEnabled: false, blockSendWhenOverheated: false }, async () => {
    enteredSend();
    await new Promise(resolve => { releaseSend = resolve; });
  });
  await entered;
  const restoring = get().importBackup(backup);
  assert.equal(isDataRestoreActive(), true);
  assert.equal(globalThis.restoreSaved, null);
  let called = false;
  const blocked = await withSendGate({ accountId: 'other' }, {}, async () => { called = true; });
  assert.equal(blocked.ok, false);
  assert.equal(called, false);
  releaseSend();
  await pending;
  assert.equal((await restoring).ok, true);
});

test('clear waits for an in-flight send, blocks new sends and replays new inbound data after clearing', async()=>{
 const {get}=setup();let release,entered;
 const ready=new Promise(resolve=>{entered=resolve;});
 const pending=withSendGate({accountId:'clearing'}, {rateLimitEnabled:false,blockSendWhenOverheated:false},async()=>{entered();await new Promise(resolve=>release=resolve);});
 await ready;
 const clearing=get().clearData();
 assert.equal(isDataRestoreActive(),true);assert.equal(auditClearCalls,0);
 const denied=await withSendGate({accountId:'other'}, {}, async()=>{throw new Error('must not send');});
 assert.equal(denied.ok,false);
 const inbound=get().ingestBridgeEvents([{type:'messages.sync',deviceId:'wa',ts:Date.now(),payload:{live:true,items:[{id:'new-during-clear',phone:'+12025550123',body:'arrived while clearing',direction:'in',sentAt:new Date().toISOString()}]}}]);
 assert.equal(get().messages.some(message=>message.body==='arrived while clearing'),false);
 release();await pending;await clearing;await inbound;
 assert.equal(isDataRestoreActive(),false);assert.equal(auditClearCalls,1);
 assert.equal(get().contacts.some(contact=>contact.id==='original'),false);
 assert.equal(get().messages.some(message=>message.body==='arrived while clearing'),true);
 await persist(get,true);
});

test('a failed clear releases the operation guard and preserves the original in-memory records',async()=>{
 const {get}=setup();const original=get().contacts;
 auditClearFail=true;
 await assert.rejects(get().clearData(),/Clear failed/);
 assert.equal(isDataRestoreActive(),false);assert.equal(get().contacts,original);
});

test('an already sliced sync pauses its remaining slices during restore', async () => {
  const { get } = setup();
  const timers = [];
  globalThis.window.setTimeout = action => { timers.push(action); return timers.length; };
  const items = Array.from({ length: 61 }, (_, i) => ({ id: 'slice-' + i, phone: '+12025550123', body: 'slice body ' + i, direction: 'in', sentAt: new Date().toISOString() }));
  get().ingestBridgeEvents([{ type: 'messages.sync', deviceId: 'wa', payload: { live: false, items } }]);
  assert.equal(get().messages.some(m => m.body === 'slice body 60'), false);
  globalThis.restoreBeforeSave = async () => {
    globalThis.restoreBeforeSave = undefined;
    timers.shift()();
    assert.equal(get().messages.some(m => m.body === 'slice body 60'), false);
  };
  assert.equal((await get().importBackup(backup)).ok, true);
  assert.equal(get().messages.some(m => m.body === 'slice body 60'), true);
  while (timers.length) timers.shift()();
});

test('ingest completion waits for the final sync slice', async () => {
  const {get}=setup(); const timers=[]; window.setTimeout=fn=>{timers.push(fn); return timers.length;};
  const items=Array.from({length:61},(_,i)=>({id:'complete-'+i,phone:'+12025550123',body:'complete '+i,direction:'in',sentAt:new Date().toISOString()}));
  let complete=false; const done=get().ingestBridgeEvents([{type:'messages.sync',deviceId:'wa',payload:{live:false,items}}]).then(()=>{complete=true;});
  await Promise.resolve(); assert.equal(complete,false);
  while(timers.length)timers.shift()(); await done;
  assert.equal(get().messages.some(m=>m.body==='complete 60'),true);
});

test('cold ACK completion waits for database update and includes its account', async () => {
  const {get}=setup(); let release; let complete=false;
  globalThis.syncAckWait=()=>new Promise(resolve=>{release=resolve;});
  const remoteJid='12025550101@s.whatsapp.net';
  const done=get().ingestBridgeEvents([{type:'messages.ack',deviceId:'wa',payload:{items:[{id:'cold',status:4,remoteJid,fromMe:true}]}}]).then(()=>{complete=true;});
  assert.deepEqual(globalThis.syncAckWritten,{accountId:'wa',items:[{id:'cold',ack:'read',remoteJid,fromMe:true}]});
  await Promise.resolve(); assert.equal(complete,false); release(); await done;
});

test('remote edits update the original message, isolate accounts and persist cold edits', async () => {
  const {get,set}=setup();
  const jid='123@s.whatsapp.net';
  const original={id:'local',waMessageId:'remote',waKey:{id:'remote',remoteJid:jid},accountId:'wa',chatId:'chat',direction:'in',sentAt:'2026-10-01T00:00:00Z',body:'Old',translation:'旧译文',translationLang:'zh'};
  set({messages:[original,{...original,id:'other',accountId:'wa-b'}]});
  const edit={id:'remote',remoteJid:jid,fromMe:false,body:'New',editedAt:50};
  await get().ingestBridgeEvents([{type:'messages.edit',deviceId:'wa',payload:{items:[edit,{...edit,body:'Stale',editedAt:40},{...edit,id:'cold'}]}}]);
  const message=get().messages.find(item=>item.id==='local');
  assert.equal(message.body,'New');
  assert.equal(message.sentAt,original.sentAt);
  assert.equal(message.edited,true);
  assert.equal(message.translation,undefined);
  assert.equal(get().messages.find(item=>item.id==='other').body,'Old');
  assert.equal(get().messages.length,2);
  assert.equal(globalThis.syncEditWritten.items.at(-1).id,'cold');
  assert.equal(globalThis.syncEditWritten.accountId,'wa');
});

test('replayed clear preserves newer messages and isolates accounts', async () => {
  const {get,set}=setup(); const make=(id,accountId,sentAt)=>({id,accountId,sentAt,chatId:'chat',body:id,direction:'in',waKey:{remoteJid:'123@s.whatsapp.net'}});
  set({messages:[make('old','wa','2026-10-01T00:00:00Z'),make('new','wa','2026-10-01T00:00:01.000Z'),make('other','wa-b','2026-10-01T00:00:00Z')]});
  await get().ingestBridgeEvents([{type:'messages.delete',deviceId:'wa',payload:{all:true,jid:'123@s.whatsapp.net',deletedBefore:'2026-10-01T00:00:00.000Z'}}]);
  assert.deepEqual(get().messages.map(m=>m.id),['new','other']);
});

test('ongoing typing cannot indefinitely hold remaining store slices or complete before they finish', async () => {
  const {get}=setup(), timers=[]; const originalNow=Date.now; let now=1700000000000;
  Date.now=()=>now; globalThis.restoreTyping=true;
  window.setTimeout=(fn,ms=0)=>{timers.push({fn,ms});return timers.length;};
  try {
    const items=Array.from({length:61},(_,i)=>({id:'typing-'+i,phone:'+12025550123',body:'typing '+i,direction:'in',sentAt:new Date().toISOString()}));
    let complete=false;
    const done=get().ingestBridgeEvents([{type:'messages.sync',deviceId:'wa',payload:{live:false,items}}]).then(()=>{complete=true;});
    assert.equal(get().messages.some(m=>m.body==='typing 60'),false);
    timers.shift().fn(); await Promise.resolve(); assert.equal(complete,false);
    assert.equal(get().messages.some(m=>m.body==='typing 60'),false);
    now+=120;
    let steps=0;while(timers.length){assert.ok(++steps<100);const t=timers.shift();now+=t.ms;t.fn();}
    await done;
    assert.equal(get().messages.some(m=>m.body==='typing 60'),true);assert.equal(complete,true);
  } finally {Date.now=originalNow;globalThis.restoreTyping=false;}
});
