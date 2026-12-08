import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
import {importPlaybooks, normalizePlaybooks, normalizePlaybookBindings, playbookBindingKey, remapPlaybookBindings, resolvePlaybook, setPlaybookConversationsProvider} from '../src/lib/aiPlaybooks.ts';
import {resolveAiReplyProfile} from '../src/lib/aiPromptScope.ts';
import {generateSuggestions, getSuggestionContextKey} from '../src/lib/aiSuggest.ts';

const book = (id, summary = id) => ({id, name: id, sourceName: `${id}.md`, content: `FULL SOURCE ${id}`, summary});
const config = () => ({aiPlaybooks: [book('overview'), book('stage-a'), book('stage-b')], aiPlaybookBindings: {}, aiSystemPrompt: 'SENDER IDENTITY', aiSystemPromptByAccountId: {}, activeAccountId: 'a', liveBaileysAccountId: 'a', chatFolders: [
  {id: 'parent', chatIds: [], scope: {type: 'account', accountId: 'a'}, aiPlaybookId: 'stage-a'},
  {id: 'child', parentId: 'parent', chatIds: ['chat'], scope: {type: 'account', accountId: 'a'}},
  {id: 'other', chatIds: ['chat'], scope: {type: 'account', accountId: 'b'}, aiPlaybookId: 'stage-b'},
]});

test('Markdown import populates actual names, keeps stable bindings and invalidates stale summaries on changed long sources', () => {
  const first = importPlaybooks([], [{name: 'first.md', text: 'Short rules'}, {name: 'long.md', text: 'x'.repeat(7000)}]);
  assert.equal(first[0].name, 'first'); assert.equal(first[0].summary, 'Short rules'); assert.equal(first[1].summary, '');
  first[1].summary = 'Reviewed long rules';
  const same = importPlaybooks(first, [{name: 'long.md', text: 'x'.repeat(7000)}]);
  assert.equal(same[1].summary, 'Reviewed long rules');
  const updated = importPlaybooks(same, [{name: 'long.md', text: 'y'.repeat(7000)}]);
  assert.equal(updated[1].id, first[1].id); assert.equal(updated[1].summary, ''); assert.equal(first[1].summary, 'Reviewed long rules');
  assert.throws(() => importPlaybooks(first, [{name:'bad.txt', text:'rules'}]));
  assert.throws(() => importPlaybooks(first, [{name:'first.md', text:'a'}, {name:'first.md', text:'b'}]));
  assert.throws(() => importPlaybooks(first, [{name:'huge.md', text:'x'.repeat(200001)}]));
});

test('normalization rejects malformed documents and bindings without repairing them to another stage', () => {
  assert.deepEqual(normalizePlaybooks([book('ok'), book('ok'), book('off'), {...book('bad'), summary:'x'.repeat(6001)}]).map(item => item.id), ['ok']);
  const key = playbookBindingKey('a','chat');
  assert.deepEqual(normalizePlaybookBindings({[key]:'missing', bad:'stage-a', '["a"]':'stage-b'}), {[key]:'missing'});
});

test('customer overrides, parent folders, account isolation, and explicit off resolve consistently', () => {
  const s = config();
  assert.equal(resolvePlaybook(s,'a','chat').id, 'stage-a');
  assert.equal(resolvePlaybook(s,'b','chat').id, 'stage-b');
  s.aiPlaybookBindings[playbookBindingKey('a','chat')] = 'stage-b';
  assert.equal(resolvePlaybook(s,'a','chat').source, 'customer');
  assert.equal(resolvePlaybook(s,'a','chat').id, 'stage-b');
  s.aiPlaybookBindings[playbookBindingKey('a','chat')] = 'off';
  assert.match(resolvePlaybook(s,'a','chat').prompt, /No Playbook is active/);
  delete s.aiPlaybookBindings[playbookBindingKey('a','chat')]; s.chatFolders[0].aiPlaybookId = 'off';
  assert.equal(resolvePlaybook(s,'a','chat').id,'off');
  s.chatFolders[0].aiPlaybookId = undefined; s.chatFolders[0].parentId = 'child';
  assert.equal(resolvePlaybook(s,'a','chat').source, 'none');
});

test('a contact shown in a shared folder uses the folder Playbook from every matching account chat', t => {
  const chats = [
    { id: 'imported', accountId: 'b', contactId: 'import' },
    { id: 'actual', accountId: 'c', contactId: 'real' },
    { id: 'fourth', accountId: 'd', contactId: 'fourth-contact' },
    { id: 'other', accountId: 'c', contactId: 'other-contact' },
  ];
  const contacts = [
    { id: 'import', phone: '+12025550100' },
    { id: 'real', channelAddress: '12025550100@s.whatsapp.net' },
    { id: 'fourth-contact', phone: '+1 202 555 0100' },
    { id: 'other-contact', channelAddress: '12025550100@lid' },
  ];
  setPlaybookConversationsProvider(() => ({ chats, contacts }));
  t.after(() => setPlaybookConversationsProvider());
  const s = config();
  const folder = { id: 'shared', name: 'Shared', scope: { type: 'all' }, chatIds: ['imported'], aiPlaybookId: 'stage-a' };
  s.chatFolders = [folder];
  assert.equal(resolvePlaybook(s, 'b', 'imported').id, 'stage-a');
  assert.equal(resolvePlaybook(s, 'c', 'actual').id, 'stage-a');
  assert.equal(resolvePlaybook(s, 'd', 'fourth').id, 'stage-a');
  assert.equal(resolvePlaybook(s, 'c', 'other').id, undefined);
  assert.match(resolveAiReplyProfile(s, 'c', 'actual').prompt, /FULL SOURCE stage-a/);

  s.aiPlaybookBindings[playbookBindingKey('c', 'actual')] = 'off';
  s.chatFolders = [{ ...folder, aiPlaybookId: 'stage-b' }];
  assert.equal(resolvePlaybook(s, 'c', 'actual').id, 'off');
  assert.equal(resolvePlaybook(s, 'd', 'fourth').id, 'stage-b');
  delete s.aiPlaybookBindings[playbookBindingKey('c', 'actual')];
  assert.equal(resolvePlaybook(s, 'c', 'actual').id, 'stage-b');

  s.chatFolders = [{ ...folder, scope: { type: 'account', accountId: 'b' } }];
  assert.equal(resolvePlaybook(s, 'c', 'actual').id, undefined);
});

test('chat merges retain account-scoped bindings and conflicting stages require a fresh choice', () => {
  const original = {[playbookBindingKey('a','old')]:'stage-a', [playbookBindingKey('b','old')]:'stage-b'};
  const moved = remapPlaybookBindings(original, new Map([['old','chat']]));
  assert.equal(moved[playbookBindingKey('a','chat')],'stage-a');
  assert.equal(moved[playbookBindingKey('b','chat')],'stage-b');
  const s = config();
  s.aiPlaybookBindings = remapPlaybookBindings({...original,[playbookBindingKey('a','chat')]:'stage-b'},new Map([['old','chat']]));
  assert.match(resolvePlaybook(s,'a','chat').error,/冲突/);
  assert.deepEqual(remapPlaybookBindings(moved,new Map([['chat',null]])),{});
});

test('missing or empty material blocks generation and only selected original sources enter prompts', () => {
  const s = config();
  let result = resolveAiReplyProfile(s, 'a', 'chat');
  assert.match(result.prompt, /SENDER IDENTITY/); assert.match(result.prompt, /stage-a/); assert.doesNotMatch(result.prompt, /overview/);
  assert.match(result.prompt, /FULL SOURCE stage-a/);assert.doesNotMatch(result.prompt, /stage-b/);
  s.aiPlaybooks = s.aiPlaybooks.filter(item => item.id !== 'stage-a');
  assert.ok(resolveAiReplyProfile(s,'a','chat').error);
  s.aiPlaybooks.push({...book('stage-a', ''),content:''});
  assert.match(resolveAiReplyProfile(s,'a','chat').error, /内容为空/);
  s.aiPlaybooks.find(item => item.id === 'stage-a').summary = 'valid';
  assert.equal(resolveAiReplyProfile(s,'a','chat').error, undefined);
});

test('non-Muse requests use their own prompt plan and keep Muse material out', async t => {
  const s = {...config(), aiProvider:'custom', customAiKey:'test', customAiBaseUrl:'https://example.invalid/v1', customAiModel:'model'};
  s.aiPromptTemplates = [{ id: 'daily', name: 'Daily', prompt: 'DAILY RULES' }];
  s.aiPromptPlanByChat = { [playbookBindingKey('a','chat')]: { mode: 'fixed', templateId: 'daily' } };
  const contact = {id:'person',accountId:'a',name:'Customer',tags:[]};
  const messages = [{id:'message',chatId:'chat',accountId:'a',direction:'in',body:'Hello',sentAt:'2026-11-10T00:00:00Z'}];
  let body;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {body=JSON.parse(init.body);return Response.json({choices:[{message:{content:'[{"text":"Hello"}]'}}]});});
  assert.equal((await generateSuggestions(contact,messages,s,{accountId:'a',chatId:'chat',count:1})).fallback,false);
  assert.match(body.messages[0].content,/DAILY RULES/); assert.doesNotMatch(body.messages[0].content,/stage-a|stage-b/);
  const before = getSuggestionContextKey(contact,messages,s,'a',{chatId:'chat'});
  s.aiPlaybooks.find(item=>item.id==='stage-a').content = 'UPDATED RULES';
  assert.equal(getSuggestionContextKey(contact,messages,s,'a',{chatId:'chat'}),before);
  s.aiPromptTemplates[0].prompt = 'UPDATED DAILY RULES';
  assert.notEqual(getSuggestionContextKey(contact,messages,s,'a',{chatId:'chat'}),before);
  const muse = resolveAiReplyProfile({...s, aiProvider:'muse'},'a','chat');
  assert.match(muse.prompt,/UPDATED RULES/);
  assert.doesNotMatch(muse.prompt,/UPDATED DAILY RULES/);
});

const src=fileURLToPath(new URL('../src',import.meta.url));
const built=await build({stdin:{contents:`export {defaultSettings, normalizeLoadedSettings} from './store/settingsDefaults'; export {buildSettingsSafe, parseBackupJson} from './lib/exportData';`,resolveDir:src},bundle:true,write:false,platform:'node',format:'esm',alias:{'@':src}});
const {defaultSettings,normalizeLoadedSettings,buildSettingsSafe,parseBackupJson}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
test('long base identities survive reload and inherit without a Playbook', () => {
  const prompt = 'Base rule. '.repeat(1000).trim();
  const restored = normalizeLoadedSettings({ ...defaultSettings, aiSystemPrompt: prompt, aiSystemPromptByAccountId: { a: prompt } });
  assert.equal(restored.aiSystemPromptByAccountId.a, prompt);
  assert.equal(resolveAiReplyProfile(restored, 'a', 'unbound').prompt, prompt);
  assert.equal(resolveAiReplyProfile(restored, 'other', 'unbound').prompt, prompt);
});
test('Muse account checks survive settings reload while malformed check records are discarded',()=>{
 const restored=normalizeLoadedSettings({...defaultSettings,museAccountChecks:{ready:{ready:true,state:'ready',checkedAt:123,message:'Available'},invalid:{ready:'yes',state:'ready',checkedAt:123},missing:{ready:false,state:'error'}}});
 assert.deepEqual(restored.museAccountChecks,{ready:{ready:true,state:'ready',checkedAt:123,message:'Available'}});
});
test('obsolete Muse identity copy settings are discarded during settings restore',()=>{
 const restored=normalizeLoadedSettings({...defaultSettings,museIdentityModeByAccountId:{muse3:'follow-primary'},museIdentitySyncByAccountId:{muse3:{primaryId:'muse1',sha256:'a'.repeat(64),syncedAt:123}}});
 assert.equal(Object.hasOwn(restored,'museIdentityModeByAccountId'),false);
 assert.equal(Object.hasOwn(restored,'museIdentitySyncByAccountId'),false);
});
test('library and account-scoped bindings survive settings reload and backup restoration', () => {
  const settings = {...defaultSettings, ...config(), aiPlaybookBindings:{[playbookBindingKey('a','chat')]:'stage-b'}};
  const safe = buildSettingsSafe(settings);
  const parsed = parseBackupJson({version:2, contacts:[{id:'person',name:'Customer',phone:'+15551234567',tags:[]}], settingsSafe:safe});
  const restored = normalizeLoadedSettings({...parsed.settingsSafe, aiPlaybookOverviewId:'overview'});
  assert.equal(restored.aiPlaybooks.length,3);
  assert.equal(Object.hasOwn(restored,'aiPlaybookOverviewId'),false);
  assert.equal(restored.aiPlaybookBindings[playbookBindingKey('a','chat')],'stage-b');
  assert.equal(restored.chatFolders.find(folder=>folder.id==='parent').aiPlaybookId,'stage-a');
});

test('prompt plans survive backup restoration for both folders and account-scoped chats', () => {
  const plan = { mode: 'rotation', templateIds: ['daily'], startDate: '2026-11-23',
    switchTime: '09:00', timeZone: 'Europe/Paris', loop: true };
  const binding = playbookBindingKey('a', 'chat');
  const settings = { ...defaultSettings, ...config(),
    aiPromptTemplates: [{ id: 'daily', name: 'Daily', prompt: 'PROMPT' }],
    aiPromptPlanByChat: { [binding]: { mode: 'fixed', templateId: 'daily' } },
  };
  settings.chatFolders[0].aiPromptPlan = plan;
  const parsed = parseBackupJson({ version: 2, contacts: [{ id: 'person', name: 'Customer', phone: '+15551234567', tags: [] }], settingsSafe: buildSettingsSafe(settings) });
  const restored = normalizeLoadedSettings(parsed.settingsSafe);
  assert.deepEqual(restored.chatFolders.find(folder => folder.id === 'parent').aiPromptPlan, plan);
  assert.deepEqual(restored.aiPromptPlanByChat[binding], settings.aiPromptPlanByChat[binding]);
});

test('legacy reusable rotation schedules migrate onto each folder and chat reference', () => {
  const binding = playbookBindingKey('a', 'chat');
  const oldDefinition = { mode: 'rotation', templateIds: ['daily'], loop: true,
    startDate: '2026-11-23', switchTime: '09:15', timeZone: 'Europe/Paris' };
  const restored = normalizeLoadedSettings({ ...defaultSettings,
    aiPromptTemplates: [{ id: 'daily', name: 'Daily', prompt: 'PROMPT' }],
    aiPromptPlans: [{ id: 'plan', name: 'Daily plan', plan: oldDefinition }],
    aiPromptPlanByChat: { [binding]: { mode: 'saved', planId: 'plan' } },
    chatFolders: [{ id: 'folder', name: 'Prospects', sort: 0, chatIds: [], scope: { type: 'all' },
      aiPromptPlan: { mode: 'saved', planId: 'plan' } }],
  });
  const schedule = { startDate: oldDefinition.startDate, switchTime: oldDefinition.switchTime, timeZone: oldDefinition.timeZone };
  assert.deepEqual(restored.aiPromptPlans[0].plan, { mode: 'rotation', templateIds: ['daily'], loop: true });
  assert.deepEqual(restored.chatFolders.find(folder => folder.id === 'folder').aiPromptPlan, { mode: 'saved', planId: 'plan', ...schedule });
  assert.deepEqual(restored.aiPromptPlanByChat[binding], { mode: 'saved', planId: 'plan', ...schedule });
  const backup = parseBackupJson({ version: 2, settingsSafe: buildSettingsSafe(restored),
    contacts: [{ id: 'person', name: 'Customer', phone: '+15551234567', tags: [] }], chats: [], messages: [] });
  const roundTrip = normalizeLoadedSettings(backup.settingsSafe);
  assert.deepEqual(roundTrip.chatFolders.find(folder => folder.id === 'folder').aiPromptPlan, restored.chatFolders.find(folder => folder.id === 'folder').aiPromptPlan);
  assert.deepEqual(roundTrip.aiPromptPlanByChat[binding], restored.aiPromptPlanByChat[binding]);
});

test('conversation plans and folder schedules survive normalization and backup restore',()=>{
 const schedule={planId:'plan',startDate:'2026-11-11',timeZone:'Europe/Paris',switchTime:'09:00'};
 const settings=normalizeLoadedSettings({...defaultSettings,aiPlaybooks:[book('one'),book('two')],aiPlaybookPlans:[{id:'plan',name:'Welcome',days:['one','two']}],chatFolders:[{id:'f',name:'F',sort:0,chatIds:[],scope:{type:'all'},aiPlaybookSchedule:schedule}]});
 const restored=normalizeLoadedSettings(parseBackupJson({version:2,settingsSafe:buildSettingsSafe(settings),contacts:[{id:"person",name:"Customer",phone:"+15551234567",tags:[]}],chats:[],messages:[]}).settingsSafe);
 assert.deepEqual(restored.aiPlaybookPlans,settings.aiPlaybookPlans);assert.deepEqual(restored.chatFolders.find(f=>f.id==='f').aiPlaybookSchedule,schedule);
});
