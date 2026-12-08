import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { resolveTargetLanguage, TRANSLATE_LANGS } from '../src/lib/translateDraft.ts';
globalThis.multiResolveTarget=resolveTargetLanguage;globalThis.multiLanguages=TRANSLATE_LANGS;
const mocks={
 react:'export const useRef=v=>globalThis.multiHooks.ref(v);export const useState=v=>globalThis.multiHooks.state(v);export const useEffect=(f,d)=>globalThis.multiHooks.effect(f,d);',
 '@/store/appStore':'export const useAppStore=Object.assign(fn=>fn(globalThis.multiState),{getState:()=>globalThis.multiState});',
 '@/i18n':'export const useI18n=()=>({t:k=>k});export const translateCurrent=k=>k;',
 '@/lib/translateDraft':'export const resolveTargetLanguage=(...a)=>globalThis.multiResolveTarget(...a);export const TRANSLATE_LANGS=globalThis.multiLanguages;export const langShortLabel=v=>v;export const translateDraftText=(...a)=>globalThis.multiTranslate(...a);',
 '@/lib/voiceRecord':'export const canRecordVoice=()=>true;export const startVoiceRecording=()=>globalThis.multiStartRecording();',
 '@/channels/mediaGate':'export const gatedMediaSend=async(_target,send)=>send();',
 '@/lib/baileys':'export const baileysSendVoice=(...a)=>{globalThis.multiVoiceSends.push(a);return Promise.resolve({id:"remote-voice"});};',
};
const built=await build({stdin:{contents:`export {useMultiWindowDraftTranslation} from './src/features/multiWindow/hooks/useMultiWindowDraftTranslation.ts';export {useVoiceRecording} from './src/components/chat/useVoiceRecording.ts';`,resolveDir:fileURLToPath(new URL('../',import.meta.url))},bundle:true,write:false,format:'esm',platform:'browser',alias:{'@':fileURLToPath(new URL('../src',import.meta.url))},plugins:[{name:'boundaries',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:undefined);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path]}));}}]});
const {useMultiWindowDraftTranslation,useVoiceRecording}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
function runtime(){const cells=[],effects=[];let i=0;const originalWindow=globalThis.window;globalThis.window={setInterval:()=>1,clearInterval(){}};globalThis.multiHooks={ref(v){return cells[i++]??={current:v};},state(v){const n=i++;cells[n]??={value:typeof v==='function'?v():v};return[cells[n].value,v=>cells[n].value=typeof v==='function'?v(cells[n].value):v];},effect(f,deps){const n=i++,old=cells[n];if(old&&deps.every((v,j)=>Object.is(v,old.deps[j])))return;cells[n]={deps,cleanup:old?.cleanup};effects.push(()=>{cells[n].cleanup?.();cells[n].cleanup=f();});}};return{render(f){i=0;const result=f();while(effects.length)effects.shift()();return result;},close(){cells.forEach(c=>c?.cleanup?.());globalThis.window=originalWindow;delete globalThis.multiHooks;}};}
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};}
function draftFixture(){const ui=runtime(),writes=[],toasts=[];let draft='你好';const opts={chatId:'a',contact:{id:'contact-a',preferredLang:'fr'},draft,getDraft:()=>draft,setDraft:v=>{draft=v;writes.push(v);}};globalThis.multiState={settings:{translateTargetLang:'en'},updateContact:(id,patch)=>{opts.contact={...opts.contact,...patch};},pushToast:(...a)=>toasts.push(a)};return{...ui,opts,writes,toasts,get draft(){return draft;},edit(v){draft=v;},render(){opts.draft=draft;return ui.render(()=>useMultiWindowDraftTranslation(opts));}};}
test('draft translation uses the contact language, supports restoring and remembering language',async()=>{const ui=draftFixture();let language;globalThis.multiTranslate=async(text,target)=>{language=target;assert.equal(text,'你好');return{text:'Bonjour',targetLang:target,fallback:false};};try{let hook=ui.render();await hook.translate();assert.equal(language,'fr');assert.equal(ui.draft,'Bonjour');hook=ui.render();assert.equal(hook.original,'你好');hook.restore();assert.equal(ui.draft,'你好');hook=ui.render();hook.changeLanguage('es');assert.equal(ui.opts.contact.preferredLang,'es');assert.equal(ui.render().target.code,'es');}finally{ui.close();}});
test('late translations cannot overwrite edits, another conversation, or a closed window',async()=>{for(const mode of ['edit','external-edit','switch','close']){const ui=draftFixture(),pending=deferred();globalThis.multiTranslate=()=>pending.promise;let closed=false;try{const hook=ui.render(),running=hook.translate();if(mode==='edit')hook.changeDraft('new draft');if(mode==='external-edit')ui.edit('new draft');if(mode==='switch'){ui.opts.chatId='b';ui.edit('你好');ui.render();}if(mode==='close'){ui.close();closed=true;}pending.resolve({text:'stale',targetLang:'fr',fallback:false});await running;assert.equal(ui.writes.includes('stale'),false,mode);}finally{if(!closed)ui.close();}}});
test('failed draft translation keeps the original text',async()=>{const ui=draftFixture();globalThis.multiTranslate=async()=>({text:'example',error:'offline',fallback:true});try{await ui.render().translate();assert.equal(ui.draft,'你好');assert.equal(ui.toasts.at(-1)[1],'error');}finally{ui.close();}});
function voiceFixture(){const ui=runtime(),queued=[],patches=[];globalThis.multiVoiceSends=[];const opts={chatId:'small-a',chatAccountId:'account-a',isBaileys:true,sending:false,chatConnected:true,resolveRecipient:()=>({contact:{id:'customer-a'},recipient:'12025550100'}),channelId:'baileys',selectedPhoneId:null,guardBlockedSend:()=>true,stickToBottom(){},setSending(){},pushToast(){},setBaileysLoginOpen(){},enqueueOutgoingMessage:input=>{queued.push(input);return 'voice-msg';},patchMessage:(...a)=>patches.push(a),updateMessageDelivery:(...a)=>patches.push(a)};return{...ui,opts,queued,patches,render:()=>ui.render(()=>useVoiceRecording(opts))};}
const session=()=>({stop:async()=>({dataUrl:'data:audio/ogg;base64,YQ==',mimeType:'audio/ogg',durationSec:2,byteLength:500}),cancel(){},pause(){},resume(){},durationSec:()=>2,level:()=>0.2});
test('voice notes keep the card conversation and sending account through the shared send pipeline',async()=>{const ui=voiceFixture(),rec=session();globalThis.multiStartRecording=async()=>rec;try{await ui.render().beginVoice();const hook=ui.render();assert.equal(hook.recording,true);hook.toggleVoicePause();assert.equal(ui.render().voicePaused,true);await ui.render().endVoice(true);assert.equal(ui.queued[0].chatId,'small-a');assert.equal(ui.queued[0].contactId,'customer-a');assert.equal(ui.queued[0].accountId,'account-a');assert.equal(globalThis.multiVoiceSends[0][2].accountId,'account-a');assert.ok(ui.patches.some(([,patch])=>patch.mediaPtt===true));}finally{ui.close();}});
test('closing or switching the card during microphone startup cancels late recording sessions',async()=>{for(const mode of ['close','switch']){const ui=voiceFixture(),pending=deferred();let cancelled=0;globalThis.multiStartRecording=()=>pending.promise;const rec={...session(),cancel:()=>cancelled++};let closed=false;try{const starting=ui.render().beginVoice();if(mode==='close'){ui.close();closed=true;}else{ui.opts.chatId='small-b';ui.opts.chatAccountId='account-b';ui.render();}pending.resolve(rec);await starting;assert.equal(cancelled,1);assert.equal(ui.queued.length,0);assert.equal(globalThis.multiVoiceSends.length,0);}finally{if(!closed)ui.close();}}});
test('cancelled recordings never enqueue or send a voice note',async()=>{const ui=voiceFixture();let cancelled=0;globalThis.multiStartRecording=async()=>({...session(),cancel:()=>cancelled++});try{await ui.render().beginVoice();await ui.render().endVoice(false);assert.equal(cancelled,1);assert.equal(ui.queued.length,0);assert.equal(globalThis.multiVoiceSends.length,0);}finally{ui.close();}});

test('a cancelled startup cannot replace a newer recording in the same window',async()=>{const ui=voiceFixture(),first=deferred(),second=deferred();let calls=0,oldCancelled=0,newCancelled=0;globalThis.multiStartRecording=()=>++calls===1?first.promise:second.promise;try{const oldStart=ui.render().beginVoice();ui.render().resetVoice();const newStart=ui.render().beginVoice();second.resolve({...session(),cancel:()=>newCancelled++});await newStart;first.resolve({...session(),cancel:()=>oldCancelled++});await oldStart;assert.equal(oldCancelled,1);assert.equal(ui.render().recording,true);await ui.render().endVoice(false);assert.equal(newCancelled,1);}finally{ui.close();}});


test('voice preview stops recording without sending, then sends only once on confirmation',async()=>{
 const ui=voiceFixture();let stops=0;globalThis.multiStartRecording=async()=>({...session(),stop:async()=>{stops++;return await session().stop();}});
 try{await ui.render().beginVoice();await ui.render().preparePreview();let hook=ui.render();assert.equal(hook.recording,false);assert.ok(hook.preview?.dataUrl);assert.equal(stops,1);assert.equal(ui.queued.length,0);assert.equal(globalThis.multiVoiceSends.length,0);
 await Promise.all([hook.endVoice(true),hook.endVoice(true)]);assert.equal(stops,1);assert.equal(ui.queued.length,1);assert.equal(globalThis.multiVoiceSends.length,1);assert.equal(ui.render().preview,null);
 }finally{ui.close();}
});

test('discarding a voice preview never sends and an offline confirmation preserves it',async()=>{
 const ui=voiceFixture();globalThis.multiStartRecording=async()=>session();try{await ui.render().beginVoice();await ui.render().preparePreview();ui.opts.chatConnected=false;await ui.render().endVoice(true);assert.ok(ui.render().preview);assert.equal(ui.queued.length,0);await ui.render().endVoice(false);assert.equal(ui.render().preview,null);assert.equal(globalThis.multiVoiceSends.length,0);}finally{ui.close();}
});

test('a voice preview cannot appear after a conversation switch or close while stopping',async()=>{
 for(const mode of ['switch','close']){const ui=voiceFixture(),pending=deferred();globalThis.multiStartRecording=async()=>({...session(),stop:()=>pending.promise});let closed=false;try{await ui.render().beginVoice();const preparing=ui.render().preparePreview();if(mode==='switch'){ui.opts.chatId='new-chat';ui.opts.chatAccountId='new-account';ui.render();}else{ui.close();closed=true;}pending.resolve(await session().stop());await preparing;if(!closed)assert.equal(ui.render().preview,null);assert.equal(ui.queued.length,0);assert.equal(globalThis.multiVoiceSends.length,0);}finally{if(!closed)ui.close();}}
});

test('short or oversized voice recordings cannot become a sendable preview',async()=>{
 for(const patch of [{durationSec:0},{byteLength:10},{durationSec:121}]){const ui=voiceFixture();globalThis.multiStartRecording=async()=>({...session(),stop:async()=>({...await session().stop(),...patch})});try{await ui.render().beginVoice();await ui.render().preparePreview();assert.equal(ui.render().preview,null);assert.equal(ui.queued.length,0);}finally{ui.close();}}
});


test('changing sending channel or bound device discards the old voice preview',async()=>{
 for(const field of ['channelId','selectedPhoneId']){const ui=voiceFixture();globalThis.multiStartRecording=async()=>session();try{await ui.render().beginVoice();await ui.render().preparePreview();assert.ok(ui.render().preview);ui.opts[field]='different-target';ui.render();assert.equal(ui.render().preview,null);assert.equal(ui.queued.length,0);}finally{ui.close();}}
});

test('useVoiceRecording keeps level/duration readers stable and avoids parent intervals',async()=>{
 const ui=voiceFixture();let intervalCalls=0,liveLevel=0.35,liveDuration=4;
 const origSetInterval=globalThis.window.setInterval;
 globalThis.window.setInterval=(...args)=>{intervalCalls++;return origSetInterval(...args);};
 globalThis.multiStartRecording=async()=>({...session(),level:()=>liveLevel,durationSec:()=>liveDuration});
 try{
  const first=ui.render();
  await first.beginVoice();
  const second=ui.render();
  assert.equal(first.readVoiceLevel,second.readVoiceLevel);
  assert.equal(first.readVoiceDuration,second.readVoiceDuration);
  assert.equal(intervalCalls,0);
  assert.equal(second.readVoiceLevel(),0.35);
  assert.equal(second.readVoiceDuration(),4);
  liveLevel=0.72;liveDuration=9;
  assert.equal(second.readVoiceLevel(),0.72);
  assert.equal(second.readVoiceDuration(),9);
 }finally{ui.close();}
});
