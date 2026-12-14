import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

test('auto-reply component scans mode changes after hydration and stops scanning on unmount', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const state = { calls: [], cleanups: [] };
  globalThis.backlogWiring = state;
  const mocks = {
    react: `export const useEffect=fn=>globalThis.backlogWiring.cleanup=fn();`,
    '@/store/appStore': `export const useAppStore={subscribe:fn=>{globalThis.backlogWiring.notify=fn;return ()=>{};},getState:()=>({updateSettings(){},settings:{},messages:[]})};`,
    '@/lib/autoReplyRuntime': `export const useAutoReplyRuntime={subscribe:()=>()=>{}};`,
    '@/lib/aiTaskRecords': `export const updateAiReplyTaskRecords=()=>[];`,
    '@/lib/aiSafety': `export const latestMessagesPerChat=x=>x;`,
    '@/lib/aiOutreach': `export const tickAiOutreach=async()=>{},stopAiOutreach=()=>{},noteOutreachOptOut=()=>{};`,
    '@/lib/appLockRuntime': `export const isAppLockActive=()=>false;`,
    '@/store/messageMemory': `export const retainMessageChats=()=>{};`,
    '@/lib/aiAutoReplyBacklog': `export const createAutoReplyBacklogScheduler=()=>({schedule:(previous,affected)=>globalThis.backlogWiring.calls.push(affected),stop:()=>globalThis.backlogWiring.stopped=true});`,
    '@/lib/aiAutoReplyState': `export const onLiveInboundMessages=()=>()=>{};`,
    '@/lib/aiAutoReply': `export const scheduleAutoReplyInbound=()=>{},stopAutoReplies=()=>{},refreshManualTakeovers=()=>{},refreshAutoReplyPause=()=>{},tickAiAutoFollowUps=async()=>{},cancelAiAutoFollowUpsForChat=()=>{},cancelInactiveAiAutoFollowUps=affected=>globalThis.backlogWiring.cleanups.push(affected),stopAiAutoFollowUps=()=>{};`,
  };
  const built = await build({entryPoints:[root+'src/components/bridge/AiAutoReplier.tsx'],bundle:true,write:false,format:'esm',platform:'node',alias:{'@':root+'src'},plugins:[{name:'boundaries',setup(b){
    b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:undefined);
    b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path]}));
  }}]});
  const previousWindow = globalThis.window;
  globalThis.window = {setInterval:()=>1,clearInterval:()=>{}};
  try {
    const {AiAutoReplier} = await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
    AiAutoReplier();
    const folder = {id:'folder',name:'Folder',chatIds:[],scope:{type:'all'}};
    const settings = {aiReplyMode:'semi',chatFolders:[folder]};
    state.notify({hydrated:true,settings:{...settings,aiReplyMode:'auto'}},{hydrated:false,settings});
    assert.equal(state.calls.length,0,'hydration must not replay old chats');
    for (const patch of [{aiReplyMode:'auto'},{chatFolders:[{...folder,autoReplyMode:'auto'}]},{aiAutoReplyPaused:false},{aiAutoReplyModeByChatId:{chat:'auto'}}]) {
      state.notify({hydrated:true,settings:{...settings,...patch}},{hydrated:true,settings});
    }
    assert.equal(state.calls.length,4);
    state.notify({hydrated:true,settings:{...settings,aiModel:'changed'}},{hydrated:true,settings});
    assert.equal(state.calls.length,4,'unrelated settings must not scan');
    const contacts = [
      {id:'a',phone:'+12025550101'}, {id:'b',phone:'+1 202 555 0101'}, {id:'other',phone:'+12025550102'},
    ];
    const chats = contacts.map(contact=>({id:contact.id,contactId:contact.id}));
    const previous = {hydrated:true,settings,contacts,chats};
    state.notify({...previous,settings:{...settings,chatFolders:[{...folder,chatIds:['a']}]}},previous);
    assert.deepEqual(state.calls.at(-1),new Set(['a','b']),'a shared folder can change both accounts for the same number');
    assert.deepEqual(state.cleanups.at(-1),state.calls.at(-1));
    state.notify({...previous,settings:{...settings,chatFolderClones:[{folderId:folder.id,sourceChatId:'a'}]}},previous);
    assert.deepEqual(state.calls.at(-1),new Set(['a','b']));
    const accountFolder = {...folder,scope:{type:'account'}};
    const accountState = {...previous,settings:{...settings,chatFolders:[accountFolder]}};
    state.notify({...accountState,settings:{...accountState.settings,chatFolders:[{...accountFolder,chatIds:['a']}]}},accountState);
    assert.deepEqual(state.calls.at(-1),new Set(['a']),'account-scoped membership does not change another account');
    const calls = state.calls.length;
    state.notify({...previous,settings:{...settings,chatFolders:[{...folder,collapsed:true}]}},previous);
    assert.equal(state.calls.length,calls,'folding a folder never checks reply modes');
    state.cleanup();
    assert.equal(state.stopped,true);
  } finally {
    state.cleanup?.();
    globalThis.window = previousWindow;
    delete globalThis.backlogWiring;
  }
});
