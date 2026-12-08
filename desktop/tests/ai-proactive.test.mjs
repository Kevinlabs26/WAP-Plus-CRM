import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const mocks={
 react:'export default {};export const useRef=current=>({current});export const useEffect=fn=>{globalThis.outreachQueueCleanup=fn();};',
 '@/channels':'export const sendRuntimeFromSettings=(s,messages)=>({...s,channelId:s.sendChannel,messages,rateLimits:{minIntervalSec:s.rateMinIntervalSec,perPhonePerMinute:s.ratePerMinute,perPhonePerHour:s.ratePerHour}});export const normalizeChannelId=id=>id;export const dispatchSendText=async(request,runtime)=>{if(globalThis.outreachBeforeTransport)await globalThis.outreachBeforeTransport();if(!runtime.canSend())return {ok:false,error:"automation_cancelled"};globalThis.outreachSent.push({request,gap:runtime.requiredMinGapSec});return {ok:true};};',
 '@/i18n':'export const translateCurrent=(key)=>key;',
 '@/store/appStore':`export const useAppStore=selector=>selector(globalThis.outreachState);useAppStore.getState=()=>globalThis.outreachState;useAppStore.setState=patch=>globalThis.outreachPatch(patch);export const flushPersist=async()=>{if(globalThis.outreachDiskError)throw Error('disk full');globalThis.outreachCheckpoints.push(structuredClone({runs:outreachState.settings.aiOutreachRuns,messages:outreachState.messages}));};`,
 '@/lib/storage':'export const loadMessagesPage=async()=>({items:globalThis.outreachHistoryItems||[]});export const saveAppState=async()=>{};export const getStorageEngine=()=>"sqlite";export const canPersistRowDeltas=()=>false;',
 './museWeb.ts':`export const museWebAccounts=async()=>({primaryId:'muse',selectedId:'muse',accounts:[{id:'muse',name:'Muse'}]});export const nextMuseAutoReplyAccount=async()=>'muse';export const generateMuseWeb=async(...args)=>{await globalThis.outreachBeforeMuseSubmit?.();await args[5]?.();return globalThis.outreachMuse();};`,
 './museSidebarData.ts':`export const museSidebarData=(_prompt,_settings,_chat,_phone,_connections,allowed)=>allowed ? JSON.stringify([{values:['Requested a catalog update'],freshForAutomaticContact:true}]) : '';export const museSidebarDataVersion=museSidebarData;`,
 '@/store/restoreGuard':'export const isDataRestoreActive=()=>false;export const getDataRestoreGeneration=()=>globalThis.outreachRestoreEpoch||0;',
 './appLockRuntime':'export const isAppLockActive=()=>false;',
};
const result=await build({stdin:{contents:`export * from './src/lib/aiOutreach.ts';export * from './src/lib/aiOutreachContext.ts';export * from './src/lib/aiOutreachRules.ts';export * from './src/lib/aiOutreachPreview.ts';export * from './src/lib/aiReplyStatus.ts';export {tickAiAutoFollowUps} from './src/lib/aiAutoReply.ts';export {SendQueueWatcher} from './src/components/bridge/SendQueueWatcher.tsx';export {normalizeLoadedSettings} from './src/store/settingsDefaults.ts';export {buildSettingsSafe,parseBackupJson} from './src/lib/exportData.ts';export {setAppLockActive} from './src/lib/appLockRuntime.ts';`,resolveDir:root},bundle:true,write:false,format:'esm',platform:'node',alias:{'@':root+'src'},plugins:[{name:'outreach-boundaries',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:undefined);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path]}));}}]});
let sequence=0;
async function fixture(mode='auto',trigger='new'){
 const api=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text+'\n//# sourceURL=ai-proactive-fixture-'+sequence+++'.js').toString('base64'));
 const original={now:Date.now,fetch:globalThis.fetch,window:globalThis.window};let now=Date.parse('2026-11-06T09:15:00Z'),calls=0,fetchGate,networkFailure=false;
 const requests=[];
 Date.now=()=>now;globalThis.outreachDiskError=false;globalThis.outreachCheckpoints=[];
 globalThis.outreachRestoreEpoch=0;
 globalThis.outreachSent=[];globalThis.outreachBeforeTransport=undefined;globalThis.outreachBeforeMuseSubmit=undefined;globalThis.window={setInterval(){return 1;},clearInterval(){},setTimeout(){return 1;}};
 globalThis.outreachHistoryItems=[];
 globalThis.outreachPatch=patch=>{outreachState={...outreachState,...(typeof patch==='function'?patch(outreachState):patch)};outreachState.messagesByChatId=Object.fromEntries(outreachState.chats.map(chat=>[chat.id,outreachState.messages.filter(message=>message.chatId===chat.id)]));};
 globalThis.fetch=async(_url,options)=>{calls++;requests.push(options?.body);if(fetchGate)await fetchGate;if(networkFailure)return Response.json({error:{message:'network failure'}},{status:503});return Response.json({choices:[{message:{content:'[{"text":"Bonjour, comment allez-vous ?"}]'}}]});};
 globalThis.outreachMuse=async()=>{calls++;if(fetchGate)await fetchGate;return JSON.stringify({action:'send',text:'Bonjour, comment allez-vous ?',reason:'A catalog update was requested.',evidence:'Requested a catalog update'});};
 const settings=api.normalizeLoadedSettings({sendChannel:'baileys',aiProvider:'custom',customAiKey:'fixture',customAiModel:'fixture',customAiBaseUrl:'https://example.invalid',aiSystemPrompt:'Be brief and warm.',aiReplyMode:'semi',activeAccountId:'b',liveBaileysAccountId:'b',waAccounts:[{id:'a',label:'A',status:'connected'},{id:'b',label:'B',status:'connected'}],chatFolders:[{id:'folder',name:'Folder',sort:0,chatIds:['chat'],scope:{type:'account',accountId:'a'},aiOutreach:{enabled:true,mode,trigger,startMode:'scheduled',time:'09:00',timeZone:'UTC',dailyLimit:10,minIdleHours:12,goal:'Ask how the person is doing.'}}]});
 if(mode==='auto'){
  settings.aiProvider='muse';
  settings.aiOutreachMuseAccountId='muse';
  settings.musePrivacyByAccountId={muse:{trainingDisabledConfirmedAt:now}};
  settings.chatFolders.find(folder=>folder.id==='folder').aiOutreach.allowSidebarData=true;
 }
 globalThis.outreachState={settings,hydrated:true,uiReady:true,baileysUi:{connection:'connected'},draftReply:'UNSENT HUMAN DRAFT',messages:[],messagesByChatId:{},
  contacts:[{id:'person',name:'Person',phone:'+12025550101',accountId:'a',tags:[],stage:'new'}],
  chats:[{id:'chat',contactId:'person',accountId:'a',phoneId:'a',contactName:'Person',updatedAt:'2026-11-05T12:00:00.000Z',lastMessage:'',hasMessageHistory:false,hasOutgoingHistory:false}],
  updateSettings(patch){outreachState={...outreachState,settings:{...outreachState.settings,...patch}};},
  enqueueOutgoingMessage(input){const message={id:'out-'+outreachState.messages.length,direction:'out',sentAt:new Date(now).toISOString(),...input};outreachState={...outreachState,messages:[...outreachState.messages,message],messagesByChatId:{...outreachState.messagesByChatId,[input.chatId]:[...(outreachState.messagesByChatId[input.chatId]||[]),message]},draftReply:'',chats:outreachState.chats.map(chat=>chat.id===input.chatId?{...chat,lastMessage:input.body,lastMessageDirection:'out',updatedAt:message.sentAt}:chat)};return message.id;},
  updateMessageDelivery(id,patch){const messages=outreachState.messages.map(message=>message.id===id?{...message,...patch}:message);outreachState={...outreachState,messages,messagesByChatId:Object.fromEntries(outreachState.chats.map(chat=>[chat.id,messages.filter(message=>message.chatId===chat.id)]))};},
  patchMessage(id,patch){outreachState.updateMessageDelivery(id,patch);},
  listRetryableOutgoing(){return outreachState.messages;},
  setDraftReply(value){outreachState={...outreachState,draftReply:value};},pushToast(){},
 };
 return {api,requests,get state(){return outreachState;},get calls(){return calls;},advance(ms){now+=ms;},get now(){return now;},gate(value){fetchGate=value;},fail(value){networkFailure=value;},close(){globalThis.outreachQueueCleanup?.();globalThis.outreachQueueCleanup=undefined;Date.now=original.now;globalThis.fetch=original.fetch;globalThis.window=original.window;api.stopAiOutreach();}};
}

function addQueuePeople(h,count=3){
 for(let i=1;i<count;i++){
  h.state.contacts.push({...h.state.contacts[0],id:`person-${i}`,phone:`+1202555010${i+1}`});
  h.state.chats.push({...h.state.chats[0],id:`chat-${i}`,contactId:`person-${i}`});
  h.state.settings.chatFolders.find(f=>f.id==='folder').chatIds.push(`chat-${i}`);
 }
}

test('scheduled outreach fills unused first-contact slots without invalidating an existing draft',async()=>{
 const h=await fixture('draft');try{
  const folder=h.state.settings.chatFolders.find(item=>item.id==='folder');
  folder.scope={type:'all'};
  Object.assign(folder.aiOutreach,{firstContactQuotas:{a:2},firstContactAssignments:{':12025550101':'a'}});
  await h.api.tickAiOutreach();
  const original=h.state.settings.aiOutreachRuns[0];
  assert.equal(original.status,'draft');
  addQueuePeople(h,3);
  globalThis.outreachPatch({chats:[...h.state.chats],contacts:[...h.state.contacts]});
  h.advance(30_000);await h.api.tickAiOutreach();
  const added=h.state.settings.aiOutreachRuns.find(run=>run.chatId==='chat-1');
  assert.equal(added?.accountId,'a');
  assert.equal(h.state.settings.aiOutreachRuns.length,2);
  assert.equal(h.api.normalizeLoadedSettings(h.state.settings).chatFolders.find(item=>item.id==='folder').aiOutreach.scheduledFirstContactAssignments[':12025550102'],'a');
  assert.equal(await h.api.queueOutreachDraft(original.id),true);
 }finally{h.close();}
});

test('scheduled outreach releases a removed unsent allocation and saves the replacement across reload',async()=>{
 const h=await fixture('draft');try{
  addQueuePeople(h,2);
  const folder=h.state.settings.chatFolders.find(item=>item.id==='folder');
  folder.scope={type:'all'};
  folder.chatIds=['chat-1'];
  Object.assign(folder.aiOutreach,{firstContactQuotas:{a:1},firstContactAssignments:{':12025550101':'a'}});
  await h.api.tickAiOutreach();
  assert.equal(h.state.settings.aiOutreachRuns[0]?.chatId,'chat-1');
  const saved=h.api.normalizeLoadedSettings(h.state.settings).chatFolders.find(item=>item.id==='folder').aiOutreach;
  assert.deepEqual(saved.scheduledFirstContactAssignments,{':12025550101':null,':12025550102':'a'});
 }finally{h.close();}
});

test('eligible people are durably listed before generation, preserving FIFO while batching generation on later ticks',async()=>{
 const h=await fixture();try{
  addQueuePeople(h,4);
  await h.api.tickAiOutreach();
  assert.deepEqual(h.state.settings.aiOutreachRuns.map(run=>run.status),['queued','queued','waiting','waiting']);
  assert.equal(h.calls,2);
  assert.ok(outreachCheckpoints.some(checkpoint=>checkpoint.runs.length===4&&checkpoint.runs.every(run=>run.status==='waiting')));
  assert.equal(h.api.normalizeLoadedSettings(h.state.settings).aiOutreachRuns.filter(run=>run.status==='waiting').length,2);
  h.advance(30000);await h.api.tickAiOutreach();
  assert.deepEqual(h.state.settings.aiOutreachRuns.map(run=>run.status),['queued','queued','queued','queued']);
  assert.equal(h.state.messages[2].chatId,'chat-2');assert.equal(h.calls,4);
 }finally{h.close();}
});

test('waiting tasks survive pause and recheck messages and single-task cancellation before spending tokens',async()=>{
 const h=await fixture();try{
  addQueuePeople(h,4);await h.api.tickAiOutreach();
  h.state.settings.aiOutreachPaused=true;h.advance(30000);await h.api.tickAiOutreach();
  assert.equal(h.calls,2);assert.equal(h.state.settings.aiOutreachRuns[2].status,'waiting');
  h.state.settings.aiOutreachPaused=false;
  h.state.chats[2].updatedAt=new Date(h.now).toISOString();h.state.chats[2].lastMessage='Bonjour';h.state.chats[2].lastMessageDirection='in';
  h.state.settings.aiOutreachRuns[3].status='cancelled';
  h.advance(30000);await h.api.tickAiOutreach();
  assert.equal(h.calls,2);assert.equal(h.state.settings.aiOutreachRuns[2].status,'cancelled');
  assert.equal(h.state.settings.aiOutreachRuns.length,4);
 }finally{h.close();}
});

test('deleting a pending outreach hides and cancels it while preserving deduplication across reload',async()=>{
 const h=await fixture('draft');try{
  await h.api.tickAiOutreach();const id=h.state.settings.aiOutreachRuns[0].id;
  await h.api.stopOutreachTask(id,true);
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'cancelled');
  assert.ok(h.api.normalizeLoadedSettings(h.state.settings).aiTaskDismissedIds.includes(`outreach:${id}`));
  const backup=h.api.parseBackupJson({version:2,contacts:h.state.contacts,settingsSafe:h.api.buildSettingsSafe(h.state.settings)});
  assert.ok(backup.settingsSafe.aiTaskDismissedIds.includes(`outreach:${id}`));
  h.advance(30000);await h.api.tickAiOutreach();assert.equal(h.calls,1);assert.equal(h.state.settings.aiOutreachRuns.length,1);
 }finally{h.close();}
});
test('deleting a just-delivered outreach record does not rewrite the successful message',async()=>{
 const h=await fixture();try{
  await h.api.tickAiOutreach();const run=h.state.settings.aiOutreachRuns[0];
  h.state.updateMessageDelivery(run.messageId,{deliveryStatus:'sent'});
  await h.api.stopOutreachTask(run.id,true);
  assert.equal(h.state.messages[0].deliveryStatus,'sent');assert.equal(h.state.settings.aiOutreachRuns[0].status,'sent');
 }finally{h.close();}
});
test('retrying a failed delivery reuses its message and rejects uncertain deliveries without another AI call',async()=>{
 const h=await fixture();try{
  await h.api.tickAiOutreach();const run=h.state.settings.aiOutreachRuns[0];
  h.state.updateMessageDelivery(run.messageId,{deliveryStatus:'failed',nextAttemptAt:undefined});run.status='failed';
  assert.equal(await h.api.retryAiOutreach(run.id),true);
  assert.equal(h.calls,1);assert.equal(h.state.messages.length,1);assert.equal(h.state.messages[0].deliveryStatus,'queued');
  h.state.updateMessageDelivery(run.messageId,{deliveryStatus:'failed',deliveryUncertain:true});h.state.settings.aiOutreachRuns[0].status='failed';
  assert.equal(await h.api.retryAiOutreach(run.id),false);
 }finally{h.close();}
});

test('an expired outreach with unconfirmed delivery blocks the same number on another account until acknowledged',async()=>{
 const h=await fixture('draft');try{
  const original=h.state.settings.chatFolders.find(folder=>folder.id==='folder');
  h.state.settings.chatFolders.push({...original,id:'other',scope:{type:'account',accountId:'b'},chatIds:['chat-b'],aiOutreach:{...original.aiOutreach}});
  h.state.chats.push({...h.state.chats[0],id:'chat-b',contactId:'person-b',accountId:'b',phoneId:'b'});
  h.state.contacts.push({...h.state.contacts[0],id:'person-b',accountId:'b'});
  const yesterday=new Date(h.now-86_400_000).toISOString();
  h.state.settings.aiOutreachRuns=[{id:'expired',folderId:'folder',chatId:'chat',accountId:'a',recipient:'+12025550101',day:yesterday.slice(0,10),at:yesterday,basisAt:yesterday,status:'expired',messageId:'unknown'}];
  globalThis.outreachPatch({messages:[{id:'unknown',chatId:'chat',accountId:'a',direction:'out',systemKind:'ai_proactive',sentAt:yesterday,body:'Previous outreach',deliveryStatus:'failed',deliveryUncertain:true}]});
  const check=()=>h.api.inspectOutreachCandidate(h.state,'other','chat-b',h.now).reason;
  assert.equal(check(),'delivery_pending');
  assert.equal((await h.api.buildOutreachPreview(h.state,['other'],h.now)).rows[0].reason,'delivery_pending');
  await h.api.tickAiOutreach();
  assert.equal(h.calls,0);
  h.state.updateMessageDelivery('unknown',{deliveryStatus:'delivered'});
  assert.equal(check(),'ready');
  original.aiOutreach.enabled=false;
  await h.api.tickAiOutreach(h.now,true);
  const next=h.state.settings.aiOutreachRuns.find(run=>run.folderId==='other');
  assert.equal(await h.api.queueOutreachDraft(next.id),true);
  globalThis.outreachBeforeTransport=()=>h.state.updateMessageDelivery('unknown',{deliveryStatus:'failed'});
  h.api.SendQueueWatcher();
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(outreachSent.length,0);
 }finally{h.close();}
});

test('deleting during generation cannot enqueue, revive or retry the hidden outreach task',async()=>{
 const h=await fixture();let release;try{
  h.gate(new Promise(resolve=>{release=resolve;}));
  const running=h.api.tickAiOutreach();
  while(!h.calls)await new Promise(resolve=>setImmediate(resolve));
  const id=h.state.settings.aiOutreachRuns[0].id;
  await h.api.stopOutreachTask(id,true);release();await running;
  assert.equal(h.state.messages.length,0);assert.ok(h.state.settings.aiTaskDismissedIds.includes(`outreach:${id}`));
  assert.equal(await h.api.retryAiOutreach(id),false);
 }finally{release?.();h.close();}
});

test('the global AI pause preserves queued automatic replies without treating pause as a send failure',async()=>{
 const h=await fixture();try{
  h.state.settings.aiReplyMode='auto';h.state.settings.aiAutoReplyPaused=true;
  const id=h.state.enqueueOutgoingMessage({chatId:'chat',contactId:'person',accountId:'a',phoneE164:'+12025550101',channelId:'baileys',body:'Bonjour',systemKind:'ai_auto_reply',deliveryStatus:'queued'});
  h.api.SendQueueWatcher();await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(h.state.messages.find(message=>message.id===id).deliveryStatus,'queued');
  assert.equal(outreachSent.length,0);
 }finally{h.close();}
});

test('proactive generation uses the folder account, durably queues once and preserves the human draft',async()=>{
 const h=await fixture();try{
  await h.api.tickAiOutreach();assert.equal(h.calls,1);assert.equal(h.state.settings.aiOutreachRuns[0].status,'queued');
  const message=h.state.messages[0];assert.equal(message.accountId,'a');assert.equal(message.systemKind,'ai_proactive');assert.equal(h.state.draftReply,'UNSENT HUMAN DRAFT');
  assert.ok(h.api.currentOutreachContext(h.state,message));
  assert.ok(outreachCheckpoints.some(checkpoint=>checkpoint.messages[0]?.deliveryStatus==='pending'&&checkpoint.runs[0]?.messageId===message.id),'run checkpoint precedes queued delivery');
  h.advance(60_000);await h.api.tickAiOutreach();assert.equal(h.calls,1);assert.equal(h.state.messages.length,1);
 }finally{h.close();}
});

test('cross-account outreach uses the last successfully contacted account and never substitutes another member when it is out of scope',async()=>{
 for(const includeLatest of [true,false])for(const coldHistory of [true,false]){
  const h=await fixture('auto','daily');try{
   const first=h.state.chats[0];first.hasMessageHistory=true;first.lastMessage='Previous A';first.lastMessageDirection='out';first.updatedAt='2026-11-05T08:00:00Z';
   h.state.contacts.push({...h.state.contacts[0],id:'person-b',accountId:'b'});
   h.state.chats.push({...first,id:'chat-b',contactId:'person-b',accountId:'b',phoneId:'b',lastMessage:'Previous B',updatedAt:'2026-11-05T10:00:00Z'});
   h.state.settings.chatFolders.find(f=>f.id==='folder').scope={type:'all'};if(includeLatest)h.state.settings.chatFolders.find(f=>f.id==='folder').chatIds.push('chat-b');
   h.state.settings.activeAccountId='a';h.state.settings.liveBaileysAccountId='a';
   const a={id:'a-old',chatId:'chat',accountId:'a',contactId:'person',direction:'out',body:'Previous A',deliveryStatus:'sent',sentAt:first.updatedAt};
   const b={...a,id:'b-new',chatId:'chat-b',accountId:'b',contactId:'person-b',body:'Previous B',sentAt:'2026-11-05T10:00:00Z'};
   h.state.messages=[a,b];h.state.messagesByChatId={chat:[a],'chat-b':[b]};
   if(coldHistory){h.state.chats[0].lastSuccessfulOutgoing={at:a.sentAt,accountId:'a'};h.state.chats[1].lastSuccessfulOutgoing={at:b.sentAt,accountId:'b'};h.state.messages=[];h.state.messagesByChatId={};}
   await h.api.tickAiOutreach();
   if(includeLatest){assert.equal(h.calls,1);assert.equal(h.state.settings.aiOutreachRuns[0].accountId,'b');assert.equal(h.state.settings.aiOutreachRuns[0].chatId,'chat-b');assert.equal(h.state.messages.at(-1).accountId,'b');}
   else{assert.equal(h.calls,0);assert.equal(h.state.settings.aiOutreachRuns.length,0);}
  }finally{h.close();}
 }
});

test('backup parsing preserves validated successful-sender metadata and rejects malformed summaries',async()=>{
 const h=await fixture();try{
  const chats=h.state.chats.map(chat=>({...chat,lastSuccessfulOutgoing:{at:'2026-11-05T10:00:00Z',accountId:'a'}}));
  const restored=h.api.parseBackupJson({version:2,contacts:h.state.contacts,chats,settingsSafe:h.api.buildSettingsSafe(h.state.settings)});
  assert.deepEqual(restored.chats[0].lastSuccessfulOutgoing,{at:'2026-11-05T10:00:00.000Z',accountId:'a'});
  chats[0].lastSuccessfulOutgoing.at='not a date';assert.equal(h.api.parseBackupJson({version:2,contacts:h.state.contacts,chats}).chats[0].lastSuccessfulOutgoing,undefined);
 }finally{h.close();}
});

test('draft confirmation reuses generated text, and double confirmation never creates duplicate messages',async()=>{
 const h=await fixture('draft');try{
  await h.api.tickAiOutreach();assert.equal(h.state.messages.length,0);const run=h.state.settings.aiOutreachRuns[0];assert.equal(run.status,'draft');
  assert.deepEqual(await Promise.all([h.api.queueOutreachDraft(run.id),h.api.queueOutreachDraft(run.id)]),[true,false]);
  assert.equal(h.calls,1);assert.equal(h.state.messages.length,1);assert.equal(h.state.settings.aiOutreachRuns[0].approved,true);assert.ok(h.api.currentOutreachContext(h.state,h.state.messages[0]));
 }finally{h.close();}
});

test('folder pause preserves a queued message and resume reuses its text without a second AI request',async()=>{
 const h=await fixture();try{
  await h.api.tickAiOutreach();const message=h.state.messages[0],key=h.api.currentOutreachContext(h.state,message);
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.paused=true;
  h.api.SendQueueWatcher();await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(outreachSent.length,0);assert.equal(h.state.messages[0].deliveryStatus,'queued');
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'queued');
  globalThis.outreachQueueCleanup?.();globalThis.outreachQueueCleanup=undefined;
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.paused=false;
  assert.equal(h.api.currentOutreachContext(h.state,h.state.messages[0]),key);
  h.api.SendQueueWatcher();await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(outreachSent.length,1);assert.equal(h.calls,1);assert.equal(h.state.messages.length,1);
 }finally{h.close();}
});

test('paused drafts stay drafts, and pausing a folder prevents new AI generation',async()=>{
 const h=await fixture('draft');try{
  await h.api.tickAiOutreach();const run=h.state.settings.aiOutreachRuns[0];h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.paused=true;
  assert.equal(await h.api.queueOutreachDraft(run.id),false);assert.equal(h.state.settings.aiOutreachRuns[0].status,'draft');
  assert.equal(h.calls,1);assert.equal(h.state.messages.length,0);
  const restored=h.api.normalizeLoadedSettings(h.state.settings);assert.equal(restored.chatFolders.find(f=>f.id==='folder').aiOutreach.paused,true);
 }finally{h.close();}
 const paused=await fixture();try{paused.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.paused=true;await paused.api.tickAiOutreach();assert.equal(paused.calls,0);}finally{paused.close();}
});

test('outreach master pause and person exclusion retain queued messages, do not alter replies, and resume without another model call',async()=>{
 for(const kind of ['master','person']){
  const h=await fixture();try{
   await h.api.tickAiOutreach();const key=h.api.currentOutreachContext(h.state,h.state.messages[0]);
   if(kind==='master')h.state.settings.aiOutreachPaused=true;else h.state.settings.aiOutreachExcludedRecipients=[':12025550101'];
   h.api.SendQueueWatcher();await new Promise(resolve=>setTimeout(resolve,25));assert.equal(outreachSent.length,0);assert.equal(h.state.messages[0].deliveryStatus,'queued');assert.equal(h.state.settings.aiReplyMode,'semi');assert.equal(h.state.settings.aiAutoReplyPaused,false);
   globalThis.outreachQueueCleanup?.();globalThis.outreachQueueCleanup=undefined;
   h.state.settings.aiOutreachPaused=false;h.state.settings.aiOutreachExcludedRecipients=[];assert.equal(h.api.currentOutreachContext(h.state,h.state.messages[0]),key);
   h.api.SendQueueWatcher();await new Promise(resolve=>setTimeout(resolve,25));assert.equal(outreachSent.length,1);assert.equal(h.calls,1);
  }finally{h.close();}
 }
});

test('instructions alone cannot activate outreach, but an enabled schedule can use the folder prompt without an extra goal',async()=>{
 const h=await fixture();try{
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.goal='';h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.enabled=false;
  await h.api.tickAiOutreach();assert.equal(h.calls,0);
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.enabled=true;h.state.settings.aiOutreachPaused=true;h.advance(31_000);await h.api.tickAiOutreach();assert.equal(h.calls,0);
  h.state.settings.aiOutreachPaused=false;h.advance(31_000);await h.api.tickAiOutreach();assert.equal(h.calls,1);assert.equal(h.state.settings.aiOutreachRuns[0].status,'queued');
 }finally{h.close();}
});

test('manual inbound reply mode does not disable an explicitly configured outreach schedule',async()=>{
 const h=await fixture();try{
  h.state.settings.chatFolders.find(f=>f.id==='folder').autoReplyMode='manual';h.state.settings.aiAutoReplyModeByChatId={chat:'manual'};
  await h.api.tickAiOutreach();assert.equal(h.calls,1);assert.equal(h.state.settings.aiOutreachRuns[0].status,'queued');assert.equal(h.state.settings.aiAutoReplyModeByChatId.chat,'manual');
 }finally{h.close();}
});

test('outreach controls survive reload, exclusions reject malformed values and backup restore pauses outreach',async()=>{
 const h=await fixture();try{
  const settings=h.api.normalizeLoadedSettings({...h.state.settings,aiOutreachPaused:true,aiOutreachExcludedRecipients:[':12025550101',':12025550101',null,12,'x'.repeat(241)]});
  assert.deepEqual(settings.aiOutreachExcludedRecipients,[':12025550101']);assert.equal(h.api.normalizeLoadedSettings(JSON.parse(JSON.stringify(settings))).aiOutreachPaused,true);
  const backup=h.api.parseBackupJson({version:2,contacts:h.state.contacts,settingsSafe:h.api.buildSettingsSafe({...settings,aiOutreachPaused:false})});
  const restored=h.api.normalizeLoadedSettings(backup.settingsSafe);assert.equal(restored.aiOutreachPaused,true);assert.deepEqual(restored.aiOutreachExcludedRecipients,[':12025550101']);assert.equal(restored.chatFolders.find(f=>f.id==='folder').aiOutreach.enabled,false);
 }finally{h.close();}
});

test('preview shares real eligibility and stays read-only with no model requests, tasks or outgoing messages',async()=>{
 const h=await fixture();try{
  const before=JSON.stringify(h.state),preview=await h.api.buildOutreachPreview(h.state,['folder'],h.now);
  assert.equal(preview.eligible,1);assert.equal(preview.readyNow,1);assert.equal(preview.rows[0].accountId,'a');assert.equal(preview.rows[0].reason,'ready');assert.equal(h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now).reason,'ready');
  assert.equal(JSON.stringify(h.state),before);assert.equal(h.calls,0);assert.equal(outreachSent.length,0);
 }finally{h.close();}
});

test('preview before enabling can estimate future eligibility without lifting the actual master pause',async()=>{
 const h=await fixture();try{
  h.advance(-75*60_000);h.state.settings.aiOutreachPaused=true;
  const stopped=await h.api.buildOutreachPreview(h.state,['folder'],h.now);assert.equal(stopped.eligible,0);assert.equal(stopped.rows[0].reason,'master_paused');
  const active=await h.api.buildOutreachPreview(h.state,['folder'],h.now,{assumeRunning:true});assert.equal(active.eligible,1);assert.equal(active.readyNow,0);assert.equal(active.rows[0].reason,'not_time');assert.equal(active.nextAt,Date.parse('2026-11-06T09:00:00Z'));
  assert.equal(h.state.settings.aiOutreachPaused,true);assert.equal(h.calls,0);
 }finally{h.close();}
});

test('preview retains same-chat task checks after the contact changes phone number',async()=>{
 const h=await fixture();try{
  h.state.settings.aiOutreachRuns=[{id:'existing',folderId:'folder',chatId:'chat',accountId:'a',recipient:'+12025550999',day:'2026-11-06',at:new Date(h.now).toISOString(),status:'queued'}];
  const result=await h.api.buildOutreachPreview(h.state,['folder'],h.now);
  assert.equal(result.rows[0].reason,h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now).reason);
  assert.equal(result.rows[0].reason,'already_contacted');assert.equal(result.eligible,0);assert.equal(h.calls,0);
 }finally{h.close();}
});

test('preview explains real blockers instead of silently reporting an empty task list',async()=>{
 const changes=[['offline',h=>h.state.settings.waAccounts[0].status='disconnected'],['person_excluded',h=>h.state.settings.aiOutreachExcludedRecipients=[':12025550101']],['missing_prompt',h=>h.state.settings.aiSystemPrompt=''],['delivery_pending',h=>{h.state.messagesByChatId.chat=[{id:'unsent',chatId:'chat',direction:'out',sentAt:h.state.chats[0].updatedAt,body:'Pending',deliveryStatus:'queued'}];}]];
 for(const [reason,change] of changes){const h=await fixture();try{change(h);const result=await h.api.buildOutreachPreview(h.state,['folder'],h.now);assert.equal(result.rows[0].reason,reason);assert.equal(result.eligible,0);assert.equal(h.calls,0);}finally{h.close();}}
});

test('preview counts each person once and excludes unrelated folder members',async()=>{
 const h=await fixture();try{
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.dailyLimit=1;
  for(let i=1;i<=2;i++){h.state.contacts.push({...h.state.contacts[0],id:'person-'+i,phone:'+1202555010'+(i+1)});h.state.chats.push({...h.state.chats[0],id:'chat-'+i,contactId:'person-'+i});h.state.settings.chatFolders.find(f=>f.id==='folder').chatIds.push('chat-'+i);}
  h.state.contacts.push({...h.state.contacts[0],id:'outside-person',phone:'+12025550199'});h.state.chats.push({...h.state.chats[0],id:'outside',contactId:'outside-person'});
  const result=await h.api.buildOutreachPreview(h.state,['folder'],h.now);assert.equal(result.rows.length,3);assert.equal(result.eligible,3);assert.ok(!result.rows.some(row=>row.chatId==='outside'));
  h.state.settings.chatFolders.push({...h.state.settings.chatFolders.find(f=>f.id==='folder'),id:'duplicate',chatIds:['chat']});
  const duplicated=await h.api.buildOutreachPreview(h.state,['folder','duplicate'],h.now);assert.equal(duplicated.eligible,3);assert.ok(duplicated.rows.some(row=>row.reason==='duplicate'));
 }finally{h.close();}
});

test('next check handles passed windows and both missing and repeated daylight-saving hours',async()=>{
 const h=await fixture();try{
  const utc={time:'09:00',timeZone:'UTC'};
  assert.equal(h.api.nextOutreachWindow(utc,Date.parse('2026-11-06T11:00:00Z')),Date.parse('2026-11-06T11:00:00Z'));
  const paris={time:'02:30',timeZone:'Europe/Paris'};
  assert.equal(h.api.nextOutreachWindow(paris,Date.parse('2026-03-29T00:50:00Z')),Date.parse('2026-03-29T01:00:00Z'));
  assert.equal(h.api.nextOutreachWindow(paris,Date.parse('2026-10-25T01:10:00Z')),Date.parse('2026-10-25T01:30:00Z'));
 }finally{h.close();}
});

test('preview can be cancelled between batches without generating or changing any records',async()=>{
 const h=await fixture();try{
  for(let i=1;i<=60;i++){h.state.contacts.push({...h.state.contacts[0],id:'person-'+i,phone:'+1202555'+String(i).padStart(4,'0')});h.state.chats.push({...h.state.chats[0],id:'chat-'+i,contactId:'person-'+i});h.state.settings.chatFolders.find(f=>f.id==='folder').chatIds.push('chat-'+i);}
  const controller=new AbortController();await assert.rejects(h.api.buildOutreachPreview(h.state,['folder'],h.now,{signal:controller.signal,onProgress:()=>controller.abort()}),/abort/i);
  assert.equal(h.calls,0);assert.equal(h.state.messages.length,0);assert.equal(h.state.settings.aiOutreachRuns.length,0);
 }finally{h.close();}
});

test('a folder pause at the final transport gate retains the unsent queue item for resume',async()=>{
 const h=await fixture();try{
  await h.api.tickAiOutreach();globalThis.outreachBeforeTransport=async()=>{h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.paused=true;};
  h.api.SendQueueWatcher();await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(outreachSent.length,0);assert.equal(h.state.messages[0].deliveryStatus,'queued');assert.equal(h.state.messages[0].retryCount,0);
  globalThis.outreachQueueCleanup?.();globalThis.outreachQueueCleanup=undefined;globalThis.outreachBeforeTransport=undefined;
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.paused=false;h.advance(6000);h.api.SendQueueWatcher();await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(outreachSent.length,1);assert.equal(h.calls,1);assert.equal(h.state.messages.length,1);
 }finally{h.close();}
});

test('chat status explains configuration and connection blocks without calling AI',async()=>{
 const h=await fixture();try{
  h.state.settings.aiProvider='custom';
  h.state.settings.aiReplyMode='auto';const status=()=>h.api.getChatAiStatus({settings:h.state.settings,chatId:'chat',accountId:'a',connected:true,thread:[],now:h.now});
  assert.equal(status().key,'ready');h.state.settings.aiAutoReplyPaused=true;assert.equal(status().key,'paused');
  h.state.settings.aiAutoReplyPaused=false;h.state.settings.aiAutoReplyModeByChatId={chat:'manual'};assert.equal(status().key,'manual');
  h.state.settings.aiAutoReplyModeByChatId={};assert.equal(h.api.getChatAiStatus({settings:h.state.settings,chatId:'chat',accountId:'a',connected:false,thread:[]}).key,'offline');
  h.state.settings.customAiKey='';assert.equal(status().key,'missingAi');h.state.settings.customAiKey='fixture';
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiPromptTemplateId='deleted';assert.equal(status().key,'invalidPrompt');assert.equal(h.calls,0);
 }finally{h.close();}
});

test('chat status ignores old or other-account runtime and follows ordered delivery and manual takeover',async()=>{
 const h=await fixture();try{
  h.state.settings.aiReplyMode='auto';const inbound={id:'in',chatId:'chat',accountId:'a',direction:'in',body:'Bonjour',sentAt:new Date(h.now).toISOString()};
  const runtime={phase:'generating',inboundId:'in',accountId:'a'};
  const status=(thread=[inbound],active=runtime)=>h.api.getChatAiStatus({settings:h.state.settings,chatId:'chat',accountId:'a',connected:true,thread,runtime:active,now:h.now});
  assert.equal(status().key,'generating');assert.equal(status([inbound],{...runtime,accountId:'b'}).key,'ready');
  assert.equal(status([inbound],{...runtime,inboundId:'old'}).key,'ready');
  const outbound={...inbound,id:'out',direction:'out',systemKind:'ai_auto_reply',deliveryStatus:'queued'};
  assert.equal(status([inbound,outbound]).key,'queued');
  assert.equal(status([outbound,inbound]).key,'generating','same timestamp cannot make an earlier reply cover a newer inbound message');
  assert.equal(status([inbound,{...outbound,deliveryStatus:'failed',lastError:'Network'}]).reason,'Network');
  assert.equal(status([inbound,{...outbound,deliveryUncertain:true}]).key,'uncertain');
  assert.equal(status([inbound,{...outbound,deliveryStatus:'sent'}]).key,'waitingReply');
  assert.equal(status([inbound,{...outbound,systemKind:undefined,deliveryStatus:'sent'}]).key,'takeover');assert.equal(h.calls,0);
 }finally{h.close();}
});

test('disabled, paused, offline, wrong-account and cold-history contacts consume no AI request',async()=>{
 const changes=[h=>h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.enabled=false,h=>h.state.settings.aiAutoReplyPaused=true,
  h=>h.state.settings.waAccounts[0].status='disconnected',h=>h.state.settings.chatFolders.find(f=>f.id==='folder').scope.accountId='b',

  h=>h.state.settings.aiAutoReplyManualChatIds=['chat'],h=>h.state.chats[0].isGroup=true];
 for(const change of changes){const h=await fixture();try{change(h);await h.api.tickAiOutreach();assert.equal(h.calls,0);assert.equal(h.state.messages.length,0);}finally{h.close();}}
});

test('editing the prompt while generation is pending discards the old result',async()=>{
 const h=await fixture();try{
  let release;h.gate(new Promise(resolve=>release=resolve));const task=h.api.tickAiOutreach();
  while(!h.calls)await new Promise(resolve=>setImmediate(resolve));h.state.settings.aiSystemPrompt='New role';release();await task;
  assert.equal(h.state.messages.length,0);assert.equal(h.state.settings.aiOutreachRuns[0].status,'cancelled');
 }finally{h.close();}
});

test('queued proactive messages are invalidated by changed identity, membership, contact address or takeover',async()=>{
 const changes=[h=>h.state.settings.aiSystemPrompt='Changed',h=>h.state.settings.chatFolders.find(f=>f.id==='folder').chatIds=[],
  h=>h.state.contacts[0].phone='+12025550109',h=>h.state.settings.aiAutoReplyPaused=true,
  h=>h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.enabled=false,h=>h.state.chats[0].accountId='b'];
 for(const change of changes){const h=await fixture();try{await h.api.tickAiOutreach();const message=h.state.messages[0];const key=h.api.currentOutreachContext(h.state,message);assert.ok(key);change(h);assert.notEqual(h.api.currentOutreachContext(h.state,message),key);}finally{h.close();}}
});

test('new incoming messages invalidate drafts and explicit opt-out enables the existing manual takeover',async()=>{
 const h=await fixture('draft');try{
  await h.api.tickAiOutreach();const run=h.state.settings.aiOutreachRuns[0];
  const incoming={id:'incoming',chatId:'chat',contactId:'person',accountId:'a',direction:'in',sentAt:new Date(h.now+1).toISOString(),body:'Do not contact me again'};
  h.state.messages.push(incoming);h.state.messagesByChatId.chat=[incoming];h.state.chats[0]={...h.state.chats[0],updatedAt:incoming.sentAt,lastMessage:incoming.body,lastMessageDirection:'in'};
  h.api.noteOutreachOptOut([incoming]);assert.ok(h.state.settings.aiAutoReplyManualChatIds.includes('chat'));
  assert.equal(await h.api.queueOutreachDraft(run.id),false);assert.equal(h.state.messages.filter(message=>message.direction==='out').length,0);
 }finally{h.close();}
});

test('next-day contact blocks unanswered inbound messages and same-day duplicate outreach',async()=>{
 const h=await fixture('draft','daily');try{
  const message={id:'manual',chatId:'chat',direction:'out',body:'Yesterday conversation',sentAt:'2026-11-05T12:00:00.000Z',deliveryStatus:'sent'};
  h.state.messages=[message];h.state.messagesByChatId.chat=[message];h.state.chats[0].lastMessage=message.body;h.state.chats[0].hasMessageHistory=true;h.state.chats[0].lastMessageDirection='out';
  assert.ok(h.api.outreachCandidate(h.state,'folder','chat',h.now));
  h.state.chats[0].replyPendingSince='2026-11-05T13:00:00Z';assert.equal(h.api.outreachCandidate(h.state,'folder','chat',h.now),null);delete h.state.chats[0].replyPendingSince;
  h.state.settings.aiOutreachRuns=[{id:'old',folderId:'folder',chatId:'chat',accountId:'a',day:'2026-11-06',at:'2026-11-05T14:00:00Z',basisAt:message.sentAt,status:'sent'}];
  assert.equal(h.api.outreachCandidate(h.state,'folder','chat',h.now),null);
 }finally{h.close();}
});

test('API failures require explicit retry, while a failed checkpoint consumes no model request',async()=>{
 const h=await fixture('draft');try{
  h.fail(true);await h.api.tickAiOutreach();const id=h.state.settings.aiOutreachRuns[0].id;assert.equal(h.state.settings.aiOutreachRuns[0].status,'failed');
  h.advance(60_000);await h.api.tickAiOutreach();assert.equal(h.calls,1);h.fail(false);
  assert.equal(await h.api.retryAiOutreach(id),true);assert.equal(h.calls,2);assert.equal(h.state.settings.aiOutreachRuns.length,1);assert.equal(h.state.settings.aiOutreachRuns[0].status,'draft');
 }finally{h.close();}
 const disk=await fixture();try{globalThis.outreachDiskError=true;await assert.rejects(disk.api.tickAiOutreach(),/disk full/);assert.equal(disk.calls,0);assert.equal(disk.state.messages.length,0);}finally{disk.close();}
});

test('prompt templates and composition survive restart and backup, while restored outreach starts disabled',async()=>{
 const h=await fixture();try{
  h.state.settings.aiPromptTemplates=[{id:'template',name:'N',prompt:'Library rule'}];h.state.settings.chatFolders.find(f=>f.id==='folder').aiPromptMode='append';h.state.settings.chatFolders.find(f=>f.id==='folder').aiPromptTemplateId='template';
  const loaded=h.api.normalizeLoadedSettings(JSON.parse(JSON.stringify(h.state.settings)));assert.equal(loaded.aiPromptTemplates[0].prompt,'Library rule');assert.equal(loaded.chatFolders.find(f=>f.id==='folder').aiPromptMode,'append');
  const backup=h.api.parseBackupJson({version:2,contacts:h.state.contacts,settingsSafe:h.api.buildSettingsSafe(loaded)});
  const restored=h.api.normalizeLoadedSettings(backup.settingsSafe);assert.equal(restored.aiPromptTemplates[0].id,'template');assert.equal(restored.chatFolders.find(f=>f.id==='folder').aiOutreach.enabled,false);
 }finally{h.close();}
});

test('extended context is the default; compact remains an explicit saved choice',async()=>{
 const h=await fixture();try{
  for(const aiContextMode of [undefined,'invalid',null])assert.equal(h.api.normalizeLoadedSettings({aiContextMode}).aiContextMode,'full');
  const compact=h.api.normalizeLoadedSettings({aiContextMode:'compact'});assert.equal(compact.aiContextMode,'compact');
  assert.equal(h.api.normalizeLoadedSettings(JSON.parse(JSON.stringify(compact))).aiContextMode,'compact');
  assert.equal(h.api.buildSettingsSafe({...compact,aiContextMode:undefined}).aiContextMode,'full');
 }finally{h.close();}
});

test('the real send queue sends to the original account with spacing and blocks prompt edits at the final dispatch gate',async()=>{
 for(const edit of [false,true]){const h=await fixture();try{
  await h.api.tickAiOutreach();if(edit)globalThis.outreachBeforeTransport=()=>{h.state.settings.aiSystemPrompt='Changed just before dispatch';};
  h.api.SendQueueWatcher();for(let i=0;i<50&&['queued','pending'].includes(h.state.messages[0].deliveryStatus);i++)await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(outreachSent.length,edit?0:1,h.state.messages[0].lastError);if(!edit){assert.equal(outreachSent[0].request.accountId,'a');assert.equal(outreachSent[0].gap,20);}
 }finally{h.close();}}
});

test('locking at the outgoing transport gate preserves the queued message and its retry count',async()=>{
 const h=await fixture();try{
  await h.api.tickAiOutreach();
  const original=h.state.messages[0];
  let tick, lockedAtGate=false;
  window.setInterval=callback=>{tick=callback;return 1;};
  globalThis.outreachBeforeTransport=()=>{lockedAtGate=true;h.api.setAppLockActive(true);};
  h.api.SendQueueWatcher();
  for(let i=0;i<50&&(!lockedAtGate||h.state.messages[0].deliveryStatus==='pending');i++)await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(lockedAtGate,true);assert.equal(outreachSent.length,0);
  assert.equal(h.state.messages[0].deliveryStatus,'queued');
  assert.equal(h.state.messages[0].retryCount,original.retryCount ?? 0);
  h.api.setAppLockActive(false);globalThis.outreachBeforeTransport=undefined;tick();
  for(let i=0;i<50&&!outreachSent.length;i++)await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(outreachSent.length,1);assert.equal(h.state.messages[0].id,original.id);
 }finally{h.api.setAppLockActive(false);h.close();}
});

test('temporary disconnection keeps queued outreach on its original account without another AI call',async()=>{
 const h=await fixture();try{
  await h.api.tickAiOutreach();h.state.settings.waAccounts[0].status='disconnected';h.api.SendQueueWatcher();for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(outreachSent.length,0);assert.equal(h.state.messages[0].deliveryStatus,'queued');assert.equal(h.state.messages[0].accountId,'a');assert.equal(h.calls,1);
 }finally{h.close();}
});

test('combined rules cover first contact and old conversations, while multilingual opt-out is explicit',async()=>{
 const h=await fixture('draft','both');try{
  assert.ok(h.api.outreachCandidate(h.state,'folder','chat',h.now));
  h.state.chats[0]={...h.state.chats[0],hasMessageHistory:true,lastMessageDirection:'out',lastMessage:'Yesterday'};
  assert.ok(h.api.outreachCandidate(h.state,'folder','chat',h.now));
  for(const text of ['别再联系我','Do not message me again','Ne m’écris plus','Ne me contactez plus'])assert.equal(h.api.isOutreachOptOut(text),true,text);
  assert.equal(h.api.isOutreachOptOut('Non merci'),false,'polite acknowledgment alone is not a permanent opt-out');
 }finally{h.close();}
});

test('a cold next-day conversation is read from disk and can be rehydrated before delivery without regenerating',async()=>{
 const h=await fixture('auto','daily');try{
  h.state.chats[0]={...h.state.chats[0],hasMessageHistory:true,lastMessage:'Yesterday',lastMessageDirection:'out'};
  globalThis.outreachHistoryItems=[{id:'old',chatId:'chat',accountId:'a',direction:'out',deliveryStatus:'sent',body:'Yesterday',sentAt:h.state.chats[0].updatedAt}];
  await h.api.tickAiOutreach();assert.equal(h.calls,1);assert.equal(h.state.settings.aiOutreachRuns[0].status,'queued');assert.ok(h.state.messages.some(message=>message.id==='old'));
  const queued=h.state.messages.find(message=>message.systemKind==='ai_proactive');h.state.messages=[queued];h.state.messagesByChatId.chat=[queued];h.advance(60_000);
  h.api.SendQueueWatcher();for(let i=0;i<50&&!outreachSent.length;i++)await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(outreachSent.length,1);assert.equal(h.calls,1);
 }finally{h.close();}
});

test('restoring data during generation cannot recreate a task from the previous dataset',async()=>{
 const h=await fixture();try{
  let release;h.gate(new Promise(resolve=>release=resolve));const task=h.api.tickAiOutreach();
  while(!h.calls)await new Promise(resolve=>setImmediate(resolve));
  globalThis.outreachRestoreEpoch++;h.state.settings.aiOutreachRuns=[];release();await task;
  assert.equal(h.state.settings.aiOutreachRuns.length,0);assert.equal(h.state.messages.length,0);
 }finally{h.close();}
});

test('restoring during draft verification cannot revive or enqueue the old task',async t=>{
 const h=await fixture('draft');try{
  await h.api.tickAiOutreach();const run=h.state.settings.aiOutreachRuns[0];let release,waiting=false;const gate=new Promise(resolve=>release=resolve);
  const digest=crypto.subtle.digest.bind(crypto.subtle);t.mock.method(crypto.subtle,'digest',async(...args)=>{waiting=true;await gate;return digest(...args);});
  const approval=h.api.queueOutreachDraft(run.id);while(!waiting)await new Promise(resolve=>setImmediate(resolve));
  globalThis.outreachRestoreEpoch++;h.state.settings.aiOutreachRuns=[];release();assert.equal(await approval,false);
  assert.equal(h.state.settings.aiOutreachRuns.length,0);assert.equal(h.state.messages.length,0);
 }finally{h.close();}
});


test('read-only large-folder preview stays bounded under repeated load',{skip:process.env.WAP_OUTREACH_SOAK!=='1'},async t=>{
 const h=await fixture();try{
  const size=Number(process.env.WAP_OUTREACH_SIZE||2000),iterations=Number(process.env.WAP_OUTREACH_ITERATIONS||20),metrics=[];
  for(let i=1;i<size;i++){h.state.contacts.push({...h.state.contacts[0],id:'person-'+i,phone:'+1202'+String(i).padStart(7,'0')});h.state.chats.push({...h.state.chats[0],id:'chat-'+i,contactId:'person-'+i});h.state.settings.chatFolders.find(f=>f.id==='folder').chatIds.push('chat-'+i);}
  for(let i=0;i<iterations;i++){const start=performance.now();const result=await h.api.buildOutreachPreview(h.state,['folder'],h.now);assert.equal(result.rows.length,size);assert.equal(result.eligible,size);if(globalThis.gc)globalThis.gc();metrics.push({iteration:i,ms:Math.round(performance.now()-start),heapBytes:process.memoryUsage().heapUsed,rssBytes:process.memoryUsage().rss});}
  assert.equal(h.calls,0);assert.equal(h.state.messages.length,0);assert.equal(h.state.settings.aiOutreachRuns.length,0);
  const growth=metrics.at(-1).heapBytes-metrics[Math.min(4,metrics.length-1)].heapBytes;assert.ok(!globalThis.gc||growth<32*1024*1024,'retained heap growth stays below 32 MiB after warmup');
  t.diagnostic(JSON.stringify({kind:'outreach-preview-load',size,iterations,gc:!!globalThis.gc,growth,metrics}));
 }finally{h.close();}
});

test('immediate round opens a temporary window and retains offline and recipient deduplication checks',async()=>{
 const h=await fixture();try{
  const rule=h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach;
  rule.time='23:00';
  assert.equal(h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now).reason,'not_time');
  rule.runNowAt=h.now;
  assert.equal(h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now).reason,'ready');
  assert.equal(h.api.nextOutreachWindow(rule,h.now),h.now);
  assert.equal(h.api.isImmediateOutreach(rule,h.now+2*3600_000),false);
  assert.equal(h.api.isImmediateOutreach(rule,h.now-1),false);
  assert.equal(h.api.normalizeOutreachRule(rule).runNowAt,h.now);
  assert.equal(rule.time,'23:00');
  h.state.settings.waAccounts[0].status='disconnected';
  assert.equal(h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now).reason,'offline');
  h.state.settings.waAccounts[0].status='connected';
  rule.dailyLimit=1;
  h.state.settings.aiOutreachRuns=[{id:'other',folderId:'folder',chatId:'chat',accountId:'a',day:h.api.outreachClock('UTC',h.now).day,at:new Date(h.now).toISOString(),basisAt:'',status:'sent'}];
  assert.equal(h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now).reason,'already_contacted');
 }finally{h.close();}
});

test('runner starts an immediate round before the regular schedule without changing that schedule',async()=>{
 const h=await fixture();try{
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.time='23:00';
  h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.runNowAt=h.now;
  await h.api.tickAiOutreach();
  assert.equal(h.calls,1);
  assert.equal(h.api.getOutreachSchedulerStatus().phase,'waiting');
  assert.ok(h.api.getOutreachSchedulerStatus().at);
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'queued');
  assert.equal(h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach.time,'23:00');
  assert.equal(h.state.draftReply,'UNSENT HUMAN DRAFT');
 }finally{h.close();}
});

test('an immediate deadline survives reload and stops a queued message at the transport gate',async()=>{
 const h=await fixture('draft');try{
  const rule=h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach;
  Object.assign(rule,{startMode:'immediate',runNowAt:h.now});
  await h.api.tickAiOutreach();
  const run=h.state.settings.aiOutreachRuns[0];
  assert.equal(run.expiresAt,h.now+2*3600_000);
  assert.equal(h.api.normalizeOutreachRuns([{...run,expiresAt:undefined}])[0].expiresAt,run.expiresAt);
  assert.equal(await h.api.queueOutreachDraft(run.id),true);
  h.advance(2*3600_000-1);
  globalThis.outreachBeforeTransport=()=>h.advance(1);
  h.api.SendQueueWatcher();
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(outreachSent.length,0);
  assert.equal(h.state.messages[0].lastError,'outreachReason.expired');
  await h.api.tickAiOutreach(h.now,true);
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'expired');
  assert.equal(await h.api.retryAiOutreach(run.id),false);
 }finally{h.close();}
});

test('retry replaces a previous Muse error with the current eligibility reason',async()=>{
 const oldError='Muse 聊天上下文不一致，请刷新后重试';
 for(const reason of ['expired','takeover','unanswered','offline','history_takeover']){
  const h=await fixture();try{
   const folder=h.state.settings.chatFolders.find(folder=>folder.id==='folder');
   Object.assign(folder.aiOutreach,{startMode:'immediate',runNowAt:h.now});
   globalThis.outreachMuse=async()=>{throw Error(oldError);};
   await h.api.tickAiOutreach();
   const previous=h.state.settings.aiOutreachRuns[0];
   assert.equal(previous.status,'failed');
   assert.equal(previous.error,oldError);

   h.state.updateSettings({aiProvider:'vertex',vertexCredential:'AQ.test-only',aiModel:'gemini-test'});
   const manual={id:'manual',chatId:'chat',direction:'out',body:'Synthetic manual message',sentAt:new Date(h.now-1000).toISOString(),deliveryStatus:'sent'};
   if(reason==='expired')h.advance(2*3600_000);
   if(reason==='takeover')globalThis.outreachPatch({messages:[manual]});
   if(reason==='unanswered')Object.assign(h.state.chats[0],{lastMessageDirection:'in',lastMessage:'Synthetic incoming message'});
   if(reason==='offline')h.state.settings.waAccounts.find(account=>account.id==='a').status='disconnected';
   if(reason==='history_takeover'){
    h.state.chats[0].hasMessageHistory=true;
    globalThis.outreachHistoryItems=[manual];
   }
   const check=h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now,previous.id);
   assert.equal(check.reason,reason==='history_takeover'?'ready':reason);
   const messagesBefore=h.state.messages.length;
   assert.equal(await h.api.retryAiOutreach(previous.id),false);
   const current=h.state.settings.aiOutreachRuns[0];
   const expectedReason=reason==='history_takeover'?'takeover':reason;
   assert.equal(current.error,`outreachReason.${expectedReason}`);
   assert.equal(current.status,'failed');
   assert.equal(current.id,previous.id);
   assert.equal(h.calls,0);
   assert.equal(h.state.messages.length,messagesBefore+(reason==='history_takeover'?1:0));
   assert.equal(outreachSent.length,0);
   assert.equal(outreachCheckpoints.at(-1).runs[0].error,current.error);
  }finally{h.close();}
 }
});

test('immediate generation that returns after the deadline becomes expired without creating a draft',async()=>{
 const h=await fixture('draft');try{
  Object.assign(h.state.settings.chatFolders.find(folder=>folder.id==='folder').aiOutreach,{startMode:'immediate',runNowAt:h.now});
  let release;h.gate(new Promise(resolve=>release=resolve));
  const pending=h.api.tickAiOutreach();
  while(!h.calls)await new Promise(resolve=>setImmediate(resolve));
  h.advance(2*3600_000);release();await pending;
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'expired');
  assert.equal(h.state.messages.length,0);
 }finally{h.close();}
});

test('a Muse request that waits past the immediate deadline is never submitted',async()=>{
 const h=await fixture();try{
  Object.assign(h.state.settings.chatFolders.find(folder=>folder.id==='folder').aiOutreach,{startMode:'immediate',runNowAt:h.now});
  globalThis.outreachBeforeMuseSubmit=()=>h.advance(2*3600_000);
  await h.api.tickAiOutreach();
  assert.equal(h.calls,0);
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'expired');
 }finally{h.close();}
});

test('automatic mode keeps a draft when Muse returns a send decision without authorized evidence',async()=>{
 const h=await fixture();try{
  h.state.settings.chatFolders.find(folder=>folder.id==='folder').aiOutreach.allowSidebarData=false;
  await h.api.tickAiOutreach();
  assert.equal(h.calls,1);
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'draft');
  assert.equal(h.state.messages.length,0);
 }finally{h.close();}
});

test('rechecking a draft queues a verified first contact on its assigned account without a model evidence quote',async()=>{
 const h=await fixture();try{
  const folder=h.state.settings.chatFolders.find(folder=>folder.id==='folder');
  folder.scope={type:'all'};
  Object.assign(folder.aiOutreach,{allowSidebarData:false,firstContactQuotas:{b:1},firstContactAssignments:{':12025550101':'b'}});
  h.state.ensureChatForContact=(contactId,accountId)=>{
   const id='assigned-chat';
   if(!h.state.chats.some(chat=>chat.id===id))globalThis.outreachPatch({chats:[...h.state.chats,{...h.state.chats[0],id,contactId,accountId,phoneId:accountId,hasMessageHistory:undefined}]});
   return id;
  };
  h.state.patchChat=(chatId,patch)=>globalThis.outreachPatch({chats:h.state.chats.map(chat=>chat.id===chatId?{...chat,...patch}:chat)});
  globalThis.outreachMuse=async()=>JSON.stringify({action:'draft',text:'Bonjour !',reason:'Human review requested.'});
  await h.api.tickAiOutreach();
  const draft=h.state.settings.aiOutreachRuns[0];
  assert.equal(draft.status,'draft');
  assert.equal(h.state.messages.length,0);
  globalThis.outreachMuse=async()=>JSON.stringify({action:'send',text:'Bonjour !',reason:'The folder permits a neutral first greeting.'});
  assert.equal(await h.api.retryAiOutreach(draft.id),true);
  const run=h.state.settings.aiOutreachRuns[0],message=h.state.messages[0];
  assert.equal(run.id,draft.id);
  assert.equal(run.status,'queued');
  assert.equal(run.accountId,'b');
  assert.equal(message.deliveryStatus,'queued');
  assert.equal(message.accountId,'b');
  assert.equal(message.chatId,'assigned-chat');
  assert.equal(h.state.messages.length,1);
  assert.ok(h.api.currentOutreachContext(h.state,message));
  assert.equal(outreachSent.length,0);
 }finally{h.close();}
});

test('rechecking unclear history keeps a draft even if Muse proposes sending',async()=>{
 const h=await fixture();try{
  const folder=h.state.settings.chatFolders.find(folder=>folder.id==='folder');
  folder.scope={type:'all'};
  Object.assign(folder.aiOutreach,{firstContactQuotas:{b:1},firstContactAssignments:{':12025550101':'b'}});
  delete h.state.chats[0].hasMessageHistory;
  await h.api.tickAiOutreach();
  const draft=h.state.settings.aiOutreachRuns[0];
  assert.equal(draft.status,'draft');
  assert.equal(await h.api.retryAiOutreach(draft.id),true);
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'draft');
  assert.equal(h.state.settings.aiOutreachRuns[0].decisionDetails.reason,'outreachReason.historyReview');
  assert.equal(h.state.messages.length,0);
 }finally{h.close();}
});

test('a folder contact can use the original WhatsApp conversation under a different saved contact ID',async()=>{
 const h=await fixture();try{
  const folder=h.state.settings.chatFolders.find(folder=>folder.id==='folder');
  folder.scope={type:'all'};
  folder.aiOutreach.firstContactQuotas={a:1};
  h.state.contacts=[...h.state.contacts,{...h.state.contacts[0],id:'original-person',accountId:'b'}];
  const at='2026-11-05T13:00:00.000Z';
  h.state.chats=[...h.state.chats,{...h.state.chats[0],id:'original-chat',contactId:'original-person',accountId:'b',phoneId:'b',updatedAt:at,hasMessageHistory:true,lastSuccessfulOutgoing:{at,accountId:'b'}}];
  await h.api.tickAiOutreach();
  const message=h.state.messages[0];
  assert.equal(h.state.settings.aiOutreachRuns[0].status,'queued');
  assert.equal(message.accountId,'b');
  assert.equal(message.contactId,'original-person');
  assert.equal(message.chatId,'original-chat');
  assert.ok(h.api.currentOutreachContext(h.state,message));
  assert.deepEqual(folder.chatIds,['chat']);
 }finally{h.close();}
});

test('welcome backup retains versions and images but restores with automation disabled',async()=>{
 const h=await fixture();try{
  const key=JSON.stringify(['a','123456@g.us']);
  const templates=['Welcome!',{text:'With image',imageDataUrl:'data:image/png;base64,iVBORw0KGgo='}];
  h.state.settings.groupWelcomeRules={[key]:{enabled:true,templates}};
  const settingsSafe=h.api.buildSettingsSafe(h.state.settings);
  const restored=h.api.parseBackupJson(JSON.parse(JSON.stringify({version:2,contacts:h.state.contacts,settingsSafe})));
  assert.deepEqual(h.api.normalizeLoadedSettings(restored.settingsSafe).groupWelcomeRules[key],{enabled:false,templates});
 }finally{h.close();}
});

test('a draft expires in its folder time zone and the next round can reconsider the same contact',async()=>{
 const h=await fixture('draft');try{
  Object.assign(h.state.settings.chatFolders.find(folder=>folder.id==='folder').aiOutreach,{time:'00:00',timeZone:'Europe/Paris'});
  await h.api.tickAiOutreach();const yesterday=h.state.settings.aiOutreachRuns[0];
  h.advance(Date.parse('2026-11-06T23:00:00Z')-h.now);
  assert.equal(h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now).reason,'ready');
  assert.equal(await h.api.queueOutreachDraft(yesterday.id),false);
  await h.api.tickAiOutreach();
  assert.deepEqual(h.state.settings.aiOutreachRuns.map(run=>[run.status,run.day]),[['expired','2026-11-06'],['draft','2026-11-07']]);
  assert.equal(h.state.settings.aiOutreachRuns[0].text,yesterday.text);
 }finally{h.close();}
});

test('old completed records are archived without truncating recent deduplication or open runs on reload',async()=>{
 const h=await fixture('draft');try{
  addQueuePeople(h,2);
  const row={folderId:'folder',chatId:'chat',accountId:'a',day:'2026-10-01',at:'2026-10-01T09:00:00Z',basisAt:'',status:'sent'};
  h.state.settings.aiOutreachRuns=[
   ...Array.from({length:10_001},(_,i)=>({...row,id:`history-${i}`})),
   {...row,id:'today',day:'2026-11-06',at:new Date(h.now).toISOString()},
  ];
  await h.api.tickAiOutreach();
  assert.equal(h.calls,1);
  const restored=h.api.normalizeLoadedSettings(h.state.settings).aiOutreachRuns;
  assert.equal(restored.length,10_003);
  assert.equal(restored.filter(run=>run.archived).length,10_001);
  assert.equal(restored.find(run=>run.id==='today').archived,undefined);
  assert.equal(restored.at(-1).chatId,'chat-1');
  assert.equal(restored.at(-1).status,'draft');
  const open={...row,id:'open',status:'waiting',archived:true};
  assert.deepEqual(h.api.normalizeOutreachRuns([open,...restored]).slice(0,1).map(run=>[run.id,run.status,run.archived]),[['open','waiting',undefined]]);
 }finally{h.close();}
});

test('a changed prompt template discards automatic follow-up output and the next attempt uses the new version',async()=>{
 const h=await fixture('draft');try{
  Object.assign(h.state.settings,{aiReplyMode:'auto',aiAutoFollowUpEnabled:true,aiAutoFollowUpEnabledAt:h.now-180_000,aiAutoFollowUpDelaysMinutes:[1]});
  h.state.settings.chatFolders.find(folder=>folder.id==='folder').aiPromptPlan={mode:'fixed',templateId:'follow-up'};
  h.state.settings.aiPromptTemplates=[{id:'follow-up',name:'Follow-up',prompt:'Use original guidance.'}];
  const base={chatId:'chat',contactId:'person',accountId:'a'};
  globalThis.outreachPatch({messages:[
   {...base,id:'inbound',direction:'in',body:'Please keep me informed.',sentAt:new Date(h.now-150_000).toISOString()},
   {...base,id:'first',direction:'out',body:'I will keep you informed.',sentAt:new Date(h.now-120_000).toISOString(),deliveryStatus:'sent',systemKind:'ai_auto_reply',aiAutoFollowUpRootId:'inbound',aiAutoFollowUpSentAt:h.now-120_000},
  ]});
  let release;h.gate(new Promise(resolve=>release=resolve));
  const pending=h.api.tickAiAutoFollowUps();
  while(!h.calls)await new Promise(resolve=>setImmediate(resolve));
  h.state.settings.aiPromptTemplates=[{...h.state.settings.aiPromptTemplates[0],prompt:'Use updated guidance.'}];
  release();await pending;
  assert.equal(h.state.messages.length,2);
  assert.match(h.state.messages[1].lastError,/提示词/);
  h.advance(60_000);
  await h.api.tickAiAutoFollowUps();
  assert.ok(h.requests[0].includes('Use original guidance.'));
  assert.ok(h.requests[1].includes('Use updated guidance.'));
  assert.equal(outreachSent.length,1);
  assert.equal(h.state.messages.at(-1).aiAutoFollowUpStep,1);
  assert.match(h.state.messages.at(-1).aiReplyContextHash,/^[a-f0-9]{64}$/);
 }finally{h.close();}
});

test('automatic follow-ups continue after server, delivered, read or played receipts',async()=>{
 for(const status of ['server','delivered','read','played']){
  const h=await fixture('draft');try{
   Object.assign(h.state.settings,{aiReplyMode:'auto',aiAutoFollowUpEnabled:true,aiAutoFollowUpEnabledAt:h.now-600_000,aiAutoFollowUpDelaysMinutes:[1,1]});
   const base={chatId:'chat',contactId:'person',accountId:'a'};
   globalThis.outreachPatch({messages:[
    {...base,id:'inbound',direction:'in',body:'Please keep me informed.',sentAt:new Date(h.now-360_000).toISOString()},
    {...base,id:'first',direction:'out',body:'I will keep you informed.',sentAt:new Date(h.now-240_000).toISOString(),deliveryStatus:'read',systemKind:'ai_auto_reply',aiAutoFollowUpRootId:'inbound',aiAutoFollowUpSentAt:h.now-240_000},
    {...base,id:'next',direction:'out',body:'An update will be available soon.',sentAt:new Date(h.now-120_000).toISOString(),deliveryStatus:status,systemKind:'ai_auto_reply',aiAutoFollowUpRootId:'inbound',aiAutoFollowUpStep:1,aiAutoFollowUpSentAt:h.now-120_000},
   ]});
   await h.api.tickAiAutoFollowUps();
   assert.equal(h.state.messages.at(-1).aiAutoFollowUpStep,2,status);
   assert.equal(outreachSent.length,1,status);
  }finally{h.close();}
 }
});

test('scheduled outreach waits for the new local day schedule after midnight',async()=>{const h=await fixture();try{const rule=h.state.settings.chatFolders.find(f=>f.id==='folder').aiOutreach;rule.time='22:55';rule.timeZone='Europe/Paris';h.advance(Date.parse('2026-11-06T23:06:00Z')-h.now);assert.equal(h.api.outreachRunClock(rule,h.now).day,'2026-11-07');assert.equal(h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now).reason,'not_time');assert.equal(h.api.nextOutreachWindow(rule,h.now),Date.parse('2026-11-07T21:55:00Z'));assert.equal(h.calls,0);}finally{h.close();}});

test('legacy allocation fields cannot reroute the current conversation to another account',async()=>{const h=await fixture();try{const folder=h.state.settings.chatFolders.find(f=>f.id==='folder');folder.scope={type:'all'};folder.aiOutreach.firstContactAssignments={':12025550101':'b'};const candidate=h.api.inspectOutreachCandidate(h.state,'folder','chat',h.now);assert.equal(candidate.candidate.accountId,'a');assert.equal(h.state.chats[0].accountId,'a');assert.equal(h.calls,0);}finally{h.close();}});

test('automatic follow-ups back off exponentially on transient errors and trip circuit breaker on login/quota failures',async()=>{
  // Part 1: exponential backoff (60s -> 120s) on transient Muse failures.
  const h1=await fixture('auto');try{
    let attempts1=0;
    Object.assign(h1.state.settings,{aiReplyMode:'auto',aiAutoFollowUpEnabled:true,aiAutoFollowUpEnabledAt:h1.now-180_000,aiAutoFollowUpDelaysMinutes:[1]});
    const base={chatId:'chat',contactId:'person',accountId:'a'};
    globalThis.outreachPatch({messages:[
      {...base,id:'inbound',direction:'in',body:'Hello',sentAt:new Date(h1.now-150_000).toISOString()},
      {...base,id:'first',direction:'out',body:'Hi there!',sentAt:new Date(h1.now-120_000).toISOString(),deliveryStatus:'sent',systemKind:'ai_auto_reply',aiAutoFollowUpRootId:'inbound',aiAutoFollowUpSentAt:h1.now-120_000},
    ]});
    globalThis.outreachMuse=async()=>{attempts1++;throw new Error('Muse 后台连接超时');};
    await h1.api.tickAiAutoFollowUps();
    assert.equal(attempts1,1);
    h1.advance(60_000);
    await h1.api.tickAiAutoFollowUps();
    assert.equal(attempts1,2);
    h1.advance(60_000);
    await h1.api.tickAiAutoFollowUps();
    assert.equal(attempts1,2,'second failure backs off for 120s, so 60s tick is skipped');
    h1.advance(60_000);
    await h1.api.tickAiAutoFollowUps();
    assert.equal(attempts1,3,'retries once full 120s backoff elapses');
  }finally{h1.close();}

  // Part 2: login/quota errors short-circuit the tick and block after 3 account-action failures.
  const h2=await fixture('auto');try{
    let attempts2=0;
    Object.assign(h2.state.settings,{aiReplyMode:'auto',aiAutoFollowUpEnabled:true,aiAutoFollowUpEnabledAt:h2.now-180_000,aiAutoFollowUpDelaysMinutes:[1]});
    h2.state.contacts.push({...h2.state.contacts[0],id:'person-2',phone:'+12025550199'});
    h2.state.chats.push({...h2.state.chats[0],id:'chat-2',contactId:'person-2'});
    globalThis.outreachPatch({messages:[
      {chatId:'chat',contactId:'person',accountId:'a',id:'in-1',direction:'in',body:'Hello 1',sentAt:new Date(h2.now-150_000).toISOString()},
      {chatId:'chat',contactId:'person',accountId:'a',id:'out-1',direction:'out',body:'Reply 1',sentAt:new Date(h2.now-120_000).toISOString(),deliveryStatus:'sent',systemKind:'ai_auto_reply',aiAutoFollowUpRootId:'in-1',aiAutoFollowUpSentAt:h2.now-120_000},
      {chatId:'chat-2',contactId:'person-2',accountId:'a',id:'in-2',direction:'in',body:'Hello 2',sentAt:new Date(h2.now-150_000).toISOString()},
      {chatId:'chat-2',contactId:'person-2',accountId:'a',id:'out-2',direction:'out',body:'Reply 2',sentAt:new Date(h2.now-120_000).toISOString(),deliveryStatus:'sent',systemKind:'ai_auto_reply',aiAutoFollowUpRootId:'in-2',aiAutoFollowUpSentAt:h2.now-120_000},
    ]});
    globalThis.outreachMuse=async()=>{attempts2++;throw new Error('请先登录 Muse 网页版');};
    await h2.api.tickAiAutoFollowUps();
    assert.equal(attempts2,1,'same tick stops immediately after account-action failure');
    h2.advance(60_000);
    await h2.api.tickAiAutoFollowUps();
    assert.equal(attempts2,2,'chat remains in 15m backoff while chat-2 gets checked once and trips');
    h2.advance(15*60_000);
    await h2.api.tickAiAutoFollowUps();
    assert.equal(attempts2,3,'chat retries after 15m and trips the tick before chat-2');
    h2.advance(15*60_000);
    await h2.api.tickAiAutoFollowUps();
    assert.equal(attempts2,4,'chat hits its 3rd failure and is blocked while breaking the tick');
    h2.advance(15*60_000);
    await h2.api.tickAiAutoFollowUps();
    assert.equal(attempts2,5,'chat is skipped while chat-2 runs its 2nd attempt');
    h2.advance(15*60_000);
    await h2.api.tickAiAutoFollowUps();
    assert.equal(attempts2,6,'chat-2 hits its 3rd failure and is now blocked');
    h2.advance(15*60_000);
    await h2.api.tickAiAutoFollowUps();
    assert.equal(attempts2,6,'both chats remain permanently blocked after 3 account-action failures');
  }finally{h2.close();}
});
