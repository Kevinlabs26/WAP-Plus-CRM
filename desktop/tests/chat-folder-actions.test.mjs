import assert from "node:assert/strict";
import test from "node:test";
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
const folderActionsBundle=await build({entryPoints:[fileURLToPath(new URL('../src/store/chatFolderActions.ts',import.meta.url))],bundle:true,write:false,platform:'node',format:'esm',alias:{'@':fileURLToPath(new URL('../src',import.meta.url))}});
const {createChatFolderActions}=await import('data:text/javascript;base64,'+Buffer.from(folderActionsBundle.outputFiles[0].text).toString('base64'));

let settings = {
  chatFolders: [
    { id: "parent", name: "Parent", sort: 0, chatIds: ["chat-1", "chat-2"] },
    { id: "child", parentId: "parent", name: "Child", sort: 1, chatIds: ["chat-3"] },
  ],
  chatFolderClones: [
    { id: "clone-1", folderId: "parent", sourceChatId: "chat-4" },
    { id: "clone-2", folderId: "child", sourceChatId: "chat-5" },
  ],
};

const actions = createChatFolderActions({
  getSettings: () => settings,
  updateSettings: (patch) => {
    settings = { ...settings, ...patch };
  },
  pushToast() {},
});

actions.clearChatFolder("parent");

assert.deepEqual(settings.chatFolders[0].chatIds, []);
assert.deepEqual(settings.chatFolders[1].chatIds, ["chat-3"]);
assert.deepEqual(settings.chatFolderClones, [
  { id: "clone-2", folderId: "child", sourceChatId: "chat-5" },
]);

console.log("chat-folder-actions.test.mjs ok");

test("folders can nest repeatedly, inherit the parent account scope and reject a missing parent", () => {
  const toasts=[];
  let settings={uiLanguage:"zh-CN",accountViewMode:{type:"account",accountId:"other"},
    chatFolders:[{id:"root",name:"Root",sort:0,collapsed:true,chatIds:[],scope:{type:"account",accountId:"wa-a"}}],chatFolderClones:[]};
  const actions=createChatFolderActions({getSettings:()=>settings,updateSettings:patch=>{settings={...settings,...patch};},pushToast:message=>toasts.push(message)});
  let parent="root";
  for(let depth=1;depth<=12;depth++) {
    const id=actions.createChatFolder(`Level ${depth}`,parent);
    assert.ok(id);assert.notEqual(id,parent);
    const child=settings.chatFolders.find(f=>f.id===id);
    assert.equal(child.parentId,parent);
    assert.deepEqual(child.scope,{type:"account",accountId:"wa-a"});
    assert.equal(settings.chatFolders.find(f=>f.id===parent).collapsed,false);
    parent=id;
  }
  assert.equal(new Set(settings.chatFolders.map(f=>f.id)).size,13);
  const before=structuredClone(settings);
  assert.equal(actions.createChatFolder("Lost","removed"),null);
  assert.deepEqual(settings,before);assert.match(toasts.at(-1),/不存在/);
});

test("a folder stays in the account where its creation dialog was opened", () => {
  const openedView = { type: "account", accountId: "wa-a" };
  let settings = { accountViewMode: { type: "account", accountId: "wa-b" }, chatFolders: [], chatFolderClones: [] };
  const actions = createChatFolderActions({
    getSettings: () => settings,
    updateSettings: patch => { settings = { ...settings, ...patch }; },
    pushToast() {},
  });
  const accountFolder = actions.createChatFolder("Account folder", undefined, openedView);
  const child = actions.createChatFolder("Child", accountFolder, settings.accountViewMode);
  const shared = actions.createChatFolder("Shared folder", undefined, { type: "all" });
  assert.deepEqual(settings.chatFolders.find(folder => folder.id === accountFolder).scope, openedView);
  assert.deepEqual(settings.chatFolders.find(folder => folder.id === child).scope, openedView);
  assert.deepEqual(settings.chatFolders.find(folder => folder.id === shared).scope, { type: "all" });
});

test("moving or copying a conversation into another account's folder leaves its membership intact", () => {
  const accountFolder = (id, accountId, chatIds = []) => ({ id, scope: { type: "account", accountId }, chatIds });
  let settings = {
    waAccounts: [{ id: "wa-a" }, { id: "wa-b" }], liveBaileysAccountId: "wa-a",
    chatFolders: [
      accountFolder("a", "wa-a", ["chat-a"]),
      accountFolder("b", "wa-b", ["chat-b"]),
      { id: "shared", scope: { type: "all" }, chatIds: [] },
    ],
    chatFolderClones: [],
    leadInbox: { collectedChatIds: [], dismissedChatIds: [] },
  };
  const actions = createChatFolderActions({
    getSettings: () => settings,
    getChatAccountId: id => ({ "chat-a": "wa-a", "chat-b": "wa-b" })[id],
    updateSettings: patch => { settings = { ...settings, ...patch }; },
    pushToast() {},
  });
  assert.equal(actions.moveChatToFolder("chat-b", "a"), false);
  assert.equal(actions.moveChatsToFolders([{ chatId: "chat-b", folderId: "a" }]), 0);
  actions.cloneChatToFolder("chat-b", "a");
  assert.deepEqual(settings.chatFolders.map(folder => folder.chatIds), [["chat-a"], ["chat-b"], []]);
  assert.deepEqual(settings.chatFolderClones, []);
  assert.equal(actions.moveChatToFolder("chat-b", "shared"), true);
  assert.deepEqual(settings.chatFolders.map(folder => folder.chatIds), [["chat-a"], [], ["chat-b"]]);
});

test("deleting an intermediate folder lifts its children while preserving deeper folders, members and copies", () => {
  let settings={chatFolders:[
    {id:"root",name:"Root",chatIds:[]},
    {id:"middle",parentId:"root",name:"Middle",chatIds:["unassigned"]},
    {id:"child",parentId:"middle",name:"Child",chatIds:["kept"]},
    {id:"leaf",parentId:"child",name:"Leaf",chatIds:["deep"]},
  ],chatFolderClones:[{id:"remove",folderId:"middle",sourceChatId:"one"},{id:"keep",folderId:"leaf",sourceChatId:"two"}]};
  const actions=createChatFolderActions({getSettings:()=>settings,updateSettings:patch=>{settings={...settings,...patch};},pushToast(){}});
  actions.deleteChatFolder("middle");
  assert.equal(settings.chatFolders.find(f=>f.id==="child").parentId,"root");
  assert.equal(settings.chatFolders.find(f=>f.id==="leaf").parentId,"child");
  assert.deepEqual(settings.chatFolders.flatMap(f=>f.chatIds),["kept","deep"]);
  assert.deepEqual(settings.chatFolderClones,[{id:"keep",folderId:"leaf",sourceChatId:"two"}]);
  actions.deleteChatFolder("root");
  assert.equal(settings.chatFolders.find(f=>f.id==="child").parentId,undefined);
  assert.equal(settings.chatFolders.find(f=>f.id==="leaf").parentId,"child");
});

test("deep folder siblings can be reordered without moving their descendants or changing parents", () => {
  const scope={type:"all"};
  let settings={chatFolders:[
    {id:"root",name:"Root",sort:0,chatIds:[],scope},
    {id:"parent",parentId:"root",name:"Parent",sort:1,chatIds:[],scope},
    ...["a","b","c"].map((id,i)=>({id,parentId:"parent",name:id,sort:3-i,chatIds:[],scope})),
    {id:"leaf",parentId:"a",name:"Leaf",sort:4,chatIds:["kept"],scope},
  ],chatFolderClones:[]};
  const actions=createChatFolderActions({getSettings:()=>settings,updateSettings:patch=>{settings={...settings,...patch};},pushToast(){}});
  actions.reorderChatFolder("c","a");
  assert.deepEqual(settings.chatFolders.filter(f=>f.parentId==="parent").sort((a,b)=>b.sort-a.sort).map(f=>f.id),["c","a","b"]);
  assert.deepEqual(settings.chatFolders.find(f=>f.id==="leaf"),{id:"leaf",parentId:"a",name:"Leaf",sort:4,chatIds:["kept"],scope});
  const before=structuredClone(settings);
  actions.reorderChatFolder("a","leaf");
  assert.deepEqual(settings,before);
});

test("placing beside can lift a subtree to the root or move it between parents without crossing account scope", () => {
  const scope={type:"account",accountId:"mine"};
  const row=(id,sort,parentId,extra={})=>({id,name:id,sort,parentId,scope,chatIds:[],...extra});
  let settings={chatFolders:[
    row("root",0), row("other",1), row("branch",3,"root"), row("leaf",2,"branch",{chatIds:["kept"]}),
    row("child",1,"other"), row("foreign",2,undefined,{scope:{type:"account",accountId:"other"}}),
  ],chatFolderClones:[{id:"copy",folderId:"leaf",sourceChatId:"copy-chat"}]};
  const actions=createChatFolderActions({getSettings:()=>settings,updateSettings:patch=>{settings={...settings,...patch};},pushToast(){}});
  const find=id=>settings.chatFolders.find(folder=>folder.id===id);
  actions.reorderChatFolder("branch","other",true);
  assert.equal(find("branch").parentId,undefined);
  assert.deepEqual(settings.chatFolders.filter(f=>!f.parentId&&f.scope===scope).sort((a,b)=>a.sort-b.sort).map(f=>f.id),["root","other","branch"]);
  actions.reorderChatFolder("branch","child");
  assert.equal(find("branch").parentId,"other");
  assert.deepEqual(settings.chatFolders.filter(f=>f.parentId==="other").sort((a,b)=>b.sort-a.sort).map(f=>f.id),["branch","child"]);
  assert.equal(find("leaf").parentId,"branch");
  assert.deepEqual(find("leaf").chatIds,["kept"]);
  assert.deepEqual(settings.chatFolderClones,[{id:"copy",folderId:"leaf",sourceChatId:"copy-chat"}]);
  const before=structuredClone(settings);
  actions.reorderChatFolder("branch","leaf");
  actions.reorderChatFolder("branch","foreign");
  assert.deepEqual(settings,before);
});
