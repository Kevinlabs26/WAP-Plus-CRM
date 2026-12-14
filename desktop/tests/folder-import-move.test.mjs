import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const mocks = {
  './persist': 'export const persist = (get, immediate) => get().testPersist(immediate);',
  './exportDataActions': 'export const exportBackup = () => {}; export const exportContactsCsv = () => {};',
  '@/lib/storage': 'export const getStorageEngine = () => "sqlite"; export const saveSecureSecrets = () => {};',
};
const folderActionsBundle=await build({stdin:{contents:`export { createChatFolderActions } from './src/store/chatFolderActions';
  export { createSettingsActionsSlice } from './src/store/settingsActionsSlice';
  export { defaultSettings, LEAD_INBOX_FOLDER_ID } from './src/store/settingsDefaults';`,resolveDir:fileURLToPath(new URL('../',import.meta.url))},
  bundle:true,write:false,platform:'node',format:'esm',alias:{'@':fileURLToPath(new URL('../src',import.meta.url))},
  plugins:[{ name:'folder-import-io',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:undefined);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path]}));} }]});
const {createChatFolderActions,createSettingsActionsSlice,defaultSettings,LEAD_INBOX_FOLDER_ID}=await import('data:text/javascript;base64,'+Buffer.from(folderActionsBundle.outputFiles[0].text).toString('base64'));
import { parseFolderPhoneEntries } from '../src/store/importPhonesToFolder.ts';

function fixture({ contacts = [], chats = [], folders, clones = [], leadInbox = {} }) {
  const persists = [];
  const writes = [];
  let state = {
    settings: { ...defaultSettings, activeAccountId:'wa-a', leadInbox:{...defaultSettings.leadInbox,...leadInbox},chatFolders:folders,chatFolderClones:clones },
    contacts,chats,followUps:[],messages:[],activities:[],selectedPhoneId:'wa-last-viewed',pushToast(){},testPersist(immediate) { persists.push(immediate); },
  };
  const ctx = { get: () => state, set: (patch) => {
    const next = typeof patch === 'function' ? patch(state) : patch;
    state = { ...state, ...next };
    writes.push(next);
  } };
  Object.assign(state, createSettingsActionsSlice(ctx));
  const actions = createChatFolderActions({
    getSettings: () => state.settings,
    updateSettings: state.updateSettings,
    pushToast() {},
  });
  return { importPhones:state.importPhonesToFolder, actions, get contacts(){return state.contacts;}, get chats(){return state.chats;},
    persists, writes, settings: () => state.settings, get state(){return state;} };
}
const person = (n, account = 'wa-a', suffix = '') => ({
  id: `c-${n}${suffix}`, name: `User ${n}`, phone: `+1202555${String(n).padStart(4, '0')}`,
  accountId: account, tags: [], stage: 'new',
});
const chat = (c, suffix = '') => ({ id: `chat-${c.id}${suffix}`, contactId: c.id, accountId: c.accountId, unread: 0 });
const folder = (id, chatIds = [], scope = { type: 'all' }) => ({ id, name: id, sort: 0, chatIds, scope });

test('plain phone lists keep every digit and never prepend the row number', () => {
  const phones = ['243975532209', '243975532210', '7243975532211'];
  assert.deepEqual(parseFolderPhoneEntries(phones.join('\n')), phones);
  const f = fixture({ folders: [folder('A')] });
  assert.deepEqual(f.importPhones('A', phones.join('\n')), { matched: 0, created: 3, skipped: 0 });
  assert.deepEqual(f.contacts.map(c => c.phone), phones.map(p => `+${p}`));
  assert.deepEqual(f.contacts.map(c => c.name), phones.map(p => `+${p}`));
});

test('an imported phone cannot reuse existing contacts with extra leading digits', () => {
  const phone = '243975532209';
  const contacts = Array.from({ length: 7 }, (_, i) => ({ ...person(i + 1), phone: `+${i + 1}${phone}` }));
  const chats = contacts.map(c => chat(c));
  const original = structuredClone(contacts);
  const f = fixture({ contacts, chats, folders: [folder('B', chats.map(c => c.id)), folder('A')] });
  assert.deepEqual(f.importPhones('A', phone), { matched: 0, created: 1, skipped: 0 });
  assert.deepEqual(f.contacts.slice(0, 7), original);
  assert.equal(f.contacts.at(-1).phone, `+${phone}`);
  assert.deepEqual(f.settings().chatFolders[0].chatIds, chats.map(c => c.id));
  assert.deepEqual(f.settings().chatFolders[1].chatIds, [f.chats[0].id]);
});

test('only full phone matches move; shared suffixes never move other people', () => {
  const exact = { ...person(1), phone: '+243 975 532 209' };
  const sibling = { ...person(1, 'wa-b', '-b'), phone: '+243975532209' };
  const extraPrefix = { ...person(2), phone: '+7243975532209' };
  const shorter = { ...person(3), phone: '+975532209' };
  const contacts = [exact, sibling, extraPrefix, shorter];
  const chats = contacts.map(c => chat(c));
  const f = fixture({ contacts, chats, folders: [folder('B', chats.map(c => c.id)), folder('A')] });
  assert.deepEqual(f.importPhones('A', '243975532209'), { matched: 1, created: 0, skipped: 0 });
  assert.deepEqual(new Set(f.settings().chatFolders[1].chatIds), new Set(chats.slice(0, 2).map(c => c.id)));
  assert.deepEqual(f.settings().chatFolders[0].chatIds, chats.slice(2).map(c => c.id));
  assert.equal(f.contacts.length, 4);
});

test('import 1-10 into A moves existing users 3-8 out of B without duplicating people or losing history', () => {
  const contacts = Array.from({ length: 11 }, (_, i) => person(i + 1));
  const chats = contacts.map(c => ({ ...chat(c), lastMessage: 'existing history', unread: 2 }));
  const before = structuredClone(chats);
  const f = fixture({ contacts, chats, folders: [folder('B', chats.slice(2, 8).map(c => c.id)), folder('A', [chats[0].id]), folder('other', [chats[10].id])] });
  const result = f.importPhones('A', contacts.slice(0, 10).map(c => c.phone).join('\n'));
  assert.deepEqual(result, { matched: 10, created: 0, skipped: 0 });
  assert.deepEqual(new Set(f.settings().chatFolders.find(x => x.id === 'A').chatIds), new Set(chats.slice(0, 10).map(c => c.id)));
  assert.deepEqual(f.settings().chatFolders.find(x => x.id === 'B').chatIds, []);
  assert.deepEqual(f.settings().chatFolders.find(x => x.id === 'other').chatIds, [chats[10].id]);
  assert.deepEqual(chats, before);
  assert.equal(contacts.length, 11);
  assert.equal(f.persists.at(-1), true);
});

test('move all placeholder/live/account sibling chats and remove old clone memberships', () => {
  const c = person(3), sibling = person(3, 'wa-b', '-b'), other = person(11);
  const chats = [chat(c), chat(c, '-live'), chat(sibling), chat(other)];
  const f = fixture({ contacts: [c, sibling, other], chats,
    folders: [folder('B', [chats[1].id, chats[2].id]), folder('A')],
    clones: [{ id: 'old', folderId: 'B', sourceChatId: chats[0].id }, { id: 'target', folderId: 'A', sourceChatId: chats[2].id }, { id: 'unrelated', folderId: 'B', sourceChatId: chats[3].id }],
  });
  f.importPhones('A', c.phone);
  assert.deepEqual(new Set(f.settings().chatFolders[1].chatIds), new Set(chats.slice(0, 3).map(c => c.id)));
  assert.deepEqual(f.settings().chatFolders[0].chatIds, []);
  assert.deepEqual(f.settings().chatFolderClones.map(c => c.id), ['unrelated']);
  const snapshot = structuredClone(f.settings());
  f.importPhones('A', `${c.phone}\n${c.phone}`);
  assert.deepEqual(f.settings(), snapshot, 'repeat imports must not duplicate folder members');
});

test('account-scoped import does not move another account chat sharing the contact', () => {
  const c = person(3), a = chat(c), b = { ...chat(c, '-other'), accountId: 'wa-b', phoneId: 'wa-b' };
  const f = fixture({ contacts: [c], chats: [b, a], folders: [folder('B', [a.id, b.id]), folder('A', [], { type: 'account', accountId: 'wa-a' })] });
  f.importPhones('A', c.phone);
  assert.deepEqual(f.settings().chatFolders[0].chatIds, [b.id]);
  assert.deepEqual(f.settings().chatFolders[1].chatIds, [a.id]);
});

test('new contacts and existing contacts without chats get target membership', () => {
  const c = person(3);
  const f = fixture({ contacts: [c], folders: [folder('A')] });
  const result = f.importPhones('A', `${c.phone}\n+12025550004\ninvalid`);
  assert.deepEqual(result, { matched: 1, created: 1, skipped: 0 });
  assert.equal(f.settings().chatFolders[0].chatIds.length, 2);
  assert.equal(f.contacts.length, 2);
  assert.equal(f.writes.length, 1, 'contacts, chats, stats and folder membership are committed together');
  assert.deepEqual(f.persists, [true]);
  const [created] = f.contacts.slice(1);
  assert.equal(created.accountId, 'wa-a', 'new contacts use the default sender, not the last viewed account');
  assert.equal(f.state.selectedContactId, created.id);
  assert.equal(f.state.activities[0].contactId, created.id);
});

test('bulk folder moves preserve lead dismissal and remove old clone memberships', () => {
  const people = [person(2), person(3), person(4)];
  const chats = people.map(c => chat(c));
  const folderId = 'lead-child';
  const leadIds = chats.slice(0, 2).map(c => c.id);
  const f = fixture({ contacts: people, chats, folders: [folder(LEAD_INBOX_FOLDER_ID),
    { ...folder(folderId, [chats[0].id]), parentId: LEAD_INBOX_FOLDER_ID }, folder('A', [chats[2].id])],
    leadInbox:{collectedChatIds:leadIds,dismissedChatIds:[]}, clones:[{id:'clone',folderId:'A',sourceChatId:chats[0].id}] });
  const phones = people.slice(0, 2).map(c => c.phone).join('\n');
  f.importPhones('A', phones);
  assert.deepEqual(f.settings().leadInbox.dismissedChatIds, leadIds);
  assert.deepEqual(f.settings().chatFolderClones, []);
  assert.deepEqual(f.settings().chatFolders[2].chatIds, [chats[2].id, ...leadIds]);
  f.importPhones('A', phones);
  assert.equal(f.writes.length, 1, 'a repeat import with identical membership performs no data write');
});

test('normal manual moves preserve explicit clones; invalid targets preserve all memberships', () => {
  const f = fixture({ folders: [folder('B', ['chat']), folder('A')], clones: [{ id: 'copy', folderId: 'B', sourceChatId: 'chat' }] });
  const before = structuredClone(f.settings());
  f.actions.moveChatToFolder('chat', 'missing', { removeClones: true });
  assert.deepEqual(f.settings(), before);
  f.actions.moveChatToFolder('chat', 'A');
  assert.equal(f.settings().chatFolderClones.length, 1);
  assert.deepEqual(f.settings().chatFolders[1].chatIds, ['chat']);
});
