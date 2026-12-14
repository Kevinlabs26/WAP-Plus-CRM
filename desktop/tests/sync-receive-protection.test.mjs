import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {stripTypeScriptTypes} from 'node:module';
import vm from 'node:vm';
import {Boom} from '@hapi/boom';
import {DisconnectReason, getErrorCodeFromStreamError} from 'baileys';
import {useEncryptedMultiFileAuthState} from '../baileys-bridge/encryptedAuthState.mjs';
import {createEventSpool} from '../baileys-bridge/eventSpool.mjs';

const source = readFileSync(new URL("../baileys-bridge/sessionTransport.mjs", import.meta.url), "utf8");
const transportCode = source.slice(
  source.indexOf("  function pauseForStorage()"),
  source.indexOf("  function scheduleReconnect()")
);
const reconnectAndConnectCode =
  "const RECONNECT_BACKOFF_MAX_MS = 45_000;\n" +
  source.slice(
    source.indexOf("  function scheduleReconnect()"),
    source.indexOf("  async function handleConnectionUpdate(")
  );
const updateAndCloseCode = source.slice(
  source.indexOf("  async function handleConnectionUpdate("),
  source.indexOf("  async function connectInternal(")
);
function transport(){
 const calls=[];
 const socket={ev:{removeAllListeners(){calls.push('detach');}},ws:{close(){calls.push('close');}},async end(){calls.push('end');}};
 const context=vm.createContext({socket,authMe:{id:'fixture-account'},connectGeneration:1,reconnectTimer:undefined,connection:'connected',qrDataUrl:'',lastError:'',connectPromise:null,disposed:false,
  storage:{eventSpool:null},clearTimeout,notifyStatusChanged(){},connectInternal:async()=>{calls.push('connect');}});
 vm.runInContext(transportCode+'\n'+reconnectAndConnectCode,context);
 return{context,calls};
}

test('transient connection setup failures keep retrying with bounded backoff and stop after recovery', async () => {
 const timers = new Map(), delays = []; let timerId = 0, attempts = 0;
 const context = vm.createContext({
  storage: {eventSpool: {health: {receivingPaused: false}}}, connection: 'error', reconnectAttempts: 0,
  reconnectTimer: undefined, connectPromise: null, disposed: false,
  setTimeout(callback, delay) { delays.push(delay); timers.set(++timerId, callback); return timerId; },
  clearTimeout(id) { timers.delete(id); },
  async connectInternal(opts) { assert.equal(opts.clearAuth, false); if (++attempts < 4) throw Error('temporary network failure'); },
 });
 vm.runInContext(reconnectAndConnectCode, context);
 await assert.rejects(() => context.connect({clearAuth: false}));
 for (let i = 0; i < 3; i++) {
  assert.equal(timers.size, 1);
  const [id, callback] = timers.entries().next().value; timers.delete(id); callback();
  for (let tick = 0; tick < 12; tick++) await Promise.resolve();
 }
 assert.equal(attempts, 4); assert.equal(timers.size, 0);
 assert.ok(delays[1] > delays[0] && delays[2] > delays[1]);
 context.reconnectAttempts = 100; context.scheduleReconnect(); assert.equal(delays.at(-1), 45_000);
 context.storage.eventSpool.health.receivingPaused = true; context.scheduleReconnect(); assert.equal(timers.size, 0);
 context.storage.eventSpool.health.receivingPaused = false; context.connection = 'logged_out';
 context.scheduleReconnect(); assert.equal(timers.size, 0);
});

function simulatedConnection(user, reconnect) {
 const timers = new Map();
 const sock = {
  user,
  authState: {creds: {registered: true}},
  ev: {on(event, listener) { assert.equal(event, 'connection.update'); this.update = listener; }},
 };
 let nextTimer = 0;
 const context = vm.createContext({
  sock, authMe: user, DisconnectReason, myGen: 1, connectGeneration: 1,
  connection: 'connected', lastError: '', qrDataUrl: '', reconnectAttempts: 0,
  reconnectTimer: undefined, connectPromise: null, disposed: false,
  storage: {eventSpool: {health: {receivingPaused: false}}}, contacts: new Map(), messages: new Map(),
  setTimeout(callback) { timers.set(++nextTimer, callback); return nextTimer; },
  clearTimeout(id) { timers.delete(id); },
  hasPendingPhonePairing() { return false; },
  QRCode: {toDataURL() { assert.fail('an existing session must not generate a QR code'); }},
  directory: {purgeSelfContacts() {}, hydrateGroupSubjects() {}},
  whatsAppWebVersion: {rejected() {}},
  logger: {warn() {}},
  trackTimer() {},
  syncDbg() {}, push() {}, notifyStatusChanged() {}, scheduleAvatarsForActive() {},
  connectInternal: reconnect,
 });
 vm.runInContext(
   reconnectAndConnectCode + '\n' + updateAndCloseCode + '\nsock.ev.on("connection.update", (u) => handleConnectionUpdate(u, sock, myGen, [2, 3000, 1]));',
   context
 );
 return {context, timers, update: sock.ev.update};
}

test('status receipt errors reconnect with the saved session and suppress QR updates', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'wap-status-reconnect-'));
 t.after(() => rmSync(dir, {recursive: true, force: true}));
 const key = randomBytes(32);
 const user = {id: 'fixture@s.whatsapp.net'};
 const {state, saveCreds} = await useEncryptedMultiFileAuthState(dir, key);
 Object.assign(state.creds, {me: user, registered: true});
 await saveCreds();
 const credsPath = join(dir, 'creds.json');
 const before = readFileSync(credsPath);

 for (const [type, code] of [['text', undefined], ['media', undefined], ['media', '500']]) {
  let attempts = 0;
  const {context, timers, update} = simulatedConnection(user, async opts => {
   assert.equal(opts.clearAuth, false);
   const restored = await useEncryptedMultiFileAuthState(dir, key);
   assert.deepEqual(restored.state.creds.me, user);
   assert.equal(restored.state.creds.registered, true);
   attempts++;
   await update({connection: 'open'});
  });
  const ack = {tag: 'ack', attrs: {class: 'status', type, id: 'synthetic-receipt'}};
  const {statusCode} = getErrorCodeFromStreamError({tag: 'stream:error', attrs: code ? {code} : {}, content: [ack]});
  assert.equal(statusCode, code ? DisconnectReason.badSession : DisconnectReason.connectionLost);
  const error = new Boom('Stream Errored (ack)', {statusCode, data: ack});
  await update({connection: 'close', lastDisconnect: {error}});
  await update({qr: 'synthetic-qr'});
  assert.equal(context.connection, 'reconnecting');
  assert.equal(context.qrDataUrl, '');
  assert.equal(timers.size, 1);
  const [id, run] = timers.entries().next().value;
  timers.delete(id);
  run();
  await context.connectPromise;
  assert.equal(attempts, 1);
  assert.equal(context.connection, 'connected');
  assert.equal(context.reconnectAttempts, 0);
  assert.deepEqual(readFileSync(credsPath), before);
 }
});

test('explicit session rejection or replacement still stops automatic reconnect', async () => {
 const cases = [
  [DisconnectReason.loggedOut, {tag: 'ack', attrs: {class: 'status'}}, 'logged_out'],
  [DisconnectReason.badSession, {tag: 'ack', attrs: {class: 'message'}}, 'logged_out'],
  [DisconnectReason.badSession, undefined, 'logged_out'],
  [DisconnectReason.connectionReplaced, undefined, 'error'],
 ];
 for (const [statusCode, data, expected] of cases) {
  const {context, timers, update} = simulatedConnection(
   {id: 'fixture@s.whatsapp.net'},
   () => assert.fail('automatic reconnect must stop'),
  );
  const error = new Boom('fixture disconnect', {statusCode, data});
  await update({connection: 'close', lastDisconnect: {error}});
  assert.equal(context.connection, expected);
  assert.equal(context.qrDataUrl, '');
  assert.equal(timers.size, 0);
 }
});

test('opening the QR dialog cannot replace a known session or clear credentials automatically', async () => {
 const card = readFileSync(new URL('../src/components/settings/BaileysConnectCard.tsx', import.meta.url), 'utf8');
 const requests = [];
 const account = {id: 'fixture-slot', historyPhoneE164: '+12025550100'};
 let status = {connection: 'logged_out'};
 const context = vm.createContext({
  tauri: true, slotAccountId: account.id, statusGeneration: {current: 0},
  currentSlotRef: {current: account.id},
  useAppStore: {getState: () => ({settings: {waAccounts: [account]}})},
  baileysStatus: async () => status,
  baileysRestart: async (clearAuth, id) => {
   requests.push([clearAuth, id]);
   status = {connection: 'qr', qrDataUrl: 'synthetic-qr'};
  },
  window: {setTimeout(callback) { callback(); }},
  t: key => key, setBusyAction() {}, setPairingCode() {}, setPairingError() {},
  setHint() {}, setStatus() {}, applyStatus() {},
  setError(message) { if (message) assert.fail(message); },
 });
 const requestCode = card.slice(card.indexOf('  const canAutoStartQr'), card.indexOf('  const requestPairing'));
 vm.runInContext(stripTypeScriptTypes(requestCode) + '\nthis.request = requestNewQr;', context);
 assert.match(card, /await requestNewQr\(true\)/);
 await context.request(true);
 delete account.historyPhoneE164;
 status.user = {id: 'fixture@s.whatsapp.net'};
 await context.request(true);
 status = {connection: 'reconnecting'};
 await context.request(true);
 assert.deepEqual(requests, []);
 status = {connection: 'error'};
 await context.request(true);
 assert.deepEqual(requests, [[false, account.id]]);
 status = {connection: 'logged_out'};
 await context.request();
 assert.deepEqual(requests, [[false, account.id], [true, account.id]]);
});

test('disk failures close the receive transport once and reconnection waits for durable recovery',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'wap-storage-protect-')),key=randomBytes(32),{context,calls}=transport();
 const blocked=join(dir,'0000000000000001-0000000000000001.pack.tmp');
 let spool;
 try{
  spool=await createEventSpool(dir,key,{retryMs:100_000,onPause:()=>context.pauseForStorage()});context.storage.eventSpool=spool;
  mkdirSync(blocked);spool.record({seq:1,type:'messages.sync',payload:{body:'retained'}});
  await assert.rejects(()=>spool.flush());
  assert.deepEqual(calls,['detach','close','end']);assert.equal(context.socket,undefined);assert.equal(context.authMe.id,'fixture-account');
  assert.equal(context.connection,'error');assert.match(context.lastError,/暂停接收/);assert.equal(context.connectGeneration,2);
  await assert.rejects(()=>context.connect({clearAuth:true}));assert.equal(calls.includes('connect'),false);
  rmSync(blocked,{recursive:true,force:true});await context.connect({clearAuth:false});
  assert.equal(calls.filter(call=>call==='connect').length,1);assert.equal(spool.health.receivingPaused,false);
  assert.equal((await spool.read(0))[0].payload.body,'retained');
 }finally{if(spool)await spool.flush();rmSync(dir,{recursive:true,force:true});}
});

test('a history burst pauses reception at 64 MiB and recovers all accepted events',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'wap-storage-pressure-')),key=randomBytes(32),{context,calls}=transport();
 let spool;
 try{
  spool=await createEventSpool(dir,key,{onPause:()=>context.pauseForStorage()});context.storage.eventSpool=spool;
  const body='x'.repeat(512*1024);let accepted=0;
  while(context.socket&&accepted<140)spool.record({seq:++accepted,type:'messages.sync',payload:{body}});
  assert.ok(spool.health.pendingBytes>=64*1024*1024&&spool.health.pendingBytes<65*1024*1024);
  assert.equal(calls.filter(call=>call==='close').length,1);assert.equal(spool.health.receivingPaused,true);
  assert.match(spool.health.warning,/已暂停接收.*尚未落盘/);
  await spool.recover();const rows=await spool.read(0,[],1000);
  assert.equal(rows.length,accepted);assert.equal(rows.at(-1).seq,accepted);assert.equal(spool.health.receivingPaused,false);
 }finally{if(spool)await spool.flush();rmSync(dir,{recursive:true,force:true});}
});
