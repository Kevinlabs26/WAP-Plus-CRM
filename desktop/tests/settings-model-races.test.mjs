import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { mockIPC } from '@tauri-apps/api/mocks';
const src = fileURLToPath(new URL('../src', import.meta.url));
const mocks={
 './PlaybookLibrary':'export const PlaybookLibrary="playbook-library";',
 './MuseWebFields':'export const MuseWebFields="muse-fields";',
 './AiUsagePanel':'export const AiUsagePanel="ai-usage";',
 react:'export const useState=v=>globalThis.modelHooks.state(v);export const useRef=v=>globalThis.modelHooks.ref(v);export const useEffect=(f,d)=>globalThis.modelHooks.effect(f,d);export const useCallback=(f,d)=>globalThis.modelHooks.callback(f,d);export const useId=()=>"test-id";',
 'react/jsx-runtime':'export const jsx=(type,props)=>({type,props});export const jsxs=jsx;export const Fragment="fragment";',
 'lucide-react':'export const Check="svg",ChevronDown="svg",FlaskConical="svg",Plug="svg";',
 '@/store/appStore':'export const useAppStore=f=>f(globalThis.modelStore);useAppStore.getState=()=>globalThis.modelStore;',
 '@/components/ui/primitives':'export const Input="input",SectionLabel="h4",Button="button";',
 '@/i18n':'export const useI18n=()=>({t:globalThis.modelTranslate});',
 '@/lib/listModels':'export const listProviderModels=(provider,settings)=>new Promise((resolve,reject)=>globalThis.modelRequests.push({provider,key:settings.openaiKey||settings.groqKey,resolve,reject}));',
 '@/lib/vertexAi':'export { VERTEX_CREDENTIAL_LIMIT, VERTEX_DEFAULT_MODEL, parseVertexServiceAccount, packVertexCredentials, unpackVertexCredentials } from "./lib/vertexAi.ts"; export const listVertexModels=(key,model,signal)=>new Promise(resolve=>globalThis.modelRequests.push({key,model,signal,resolve}));',
};
const built=await build({entryPoints:[fileURLToPath(new URL('../src/components/settings/SettingsAiPanel.tsx',import.meta.url))],bundle:true,write:false,format:'esm',platform:'browser',jsx:'automatic',loader:{'.svg':'dataurl'},alias:{'@':src},plugins:[{name:'mocks',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:undefined);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],resolveDir:src}));}}]});
const {AiServiceFields,ModelPicker,SettingsAiPanel}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
const nodes=t=>Array.isArray(t)?t.flatMap(nodes):t?.props?[t,...nodes(t.props.children)]:[];
const resolveLocalAiSetup=()=>{
 const previous=modelStore.settings.aiProvider;
 modelStore.settings={...modelStore.settings,aiProvider:'ollama'};
 const setup=nodes(SettingsAiPanel()).find(node=>node.type?.name==='LocalAiSetup')?.type;
 modelStore.settings={...modelStore.settings,aiProvider:previous};
 assert.ok(setup,'Expected LocalAiSetup when aiProvider is ollama');
 return setup;
};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function setupHooks(){
 const cells=[],effects=[];let index=0,writes=0;
 const equal=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
 globalThis.modelRequests=[];globalThis.modelTranslate=k=>k;
 globalThis.modelStore={settings:{aiProvider:'openai',openaiKey:'test-a',aiModel:''},updateSettings:()=>{}};
 globalThis.modelHooks={
  state(initial){const n=index++;cells[n]??={value:initial};return[cells[n].value,value=>{writes++;cells[n].value=value;}];},
  ref(value){return cells[index++]??={current:value};},
  callback(fn,deps){const n=index++;if(!equal(cells[n]?.deps,deps))cells[n]={deps,fn};return cells[n].fn;},
  effect(fn,deps){const n=index++;if(!equal(cells[n]?.deps,deps)){const old=cells[n];cells[n]={deps};effects.push(()=>{old?.cleanup?.();cells[n].cleanup=fn();});}},
 };
 return {
  render(view){index=0;const tree=view();effects.splice(0).forEach(fn=>fn());return nodes(tree);},
  unmount(){cells.forEach(cell=>cell?.cleanup?.());},
  reset(){this.unmount();cells.length=0;effects.length=0;index=0;},
  writes:()=>writes,
  close(){for(const key of ['modelHooks','modelRequests','modelTranslate','modelStore'])delete globalThis[key];},
 };
}
test('only the latest model request can update the list, including credential changes and unmount',async()=>{
 const hooks=setupHooks();
 const render=()=>hooks.render(()=>ModelPicker({settings:modelStore.settings,onModelChange:()=>{}}));
 const options=()=>render().filter(node=>node.type==='option').map(node=>node.props.value);
 try {
  render();assert.equal(modelRequests.length,1);
  modelStore.settings={aiProvider:'groq',groqKey:'test-b',aiModel:''};render();assert.equal(modelRequests.length,2);
  modelRequests[1].resolve([{id:'groq-model',label:'Groq'}]);await tick();assert.ok(options().includes('groq-model'));
  modelRequests[0].reject(new Error('old provider error'));await tick();assert.ok(options().includes('groq-model'));
  modelStore.settings={...modelStore.settings,groqKey:'test-b-new'};render();assert.equal(modelRequests.length,3);
  modelRequests[2].resolve([{id:'new-key-model',label:'New'}]);await tick();assert.ok(options().includes('new-key-model'));assert.ok(!options().includes('groq-model'));
  const refresh=render().find(node=>node.type==='button');refresh.props.onClick();refresh.props.onClick();assert.equal(modelRequests.length,5);
  modelRequests[4].resolve([{id:'latest-refresh',label:'Latest'}]);await tick();
  modelRequests[3].resolve([{id:'stale-refresh',label:'Stale'}]);await tick();
  assert.ok(options().includes('latest-refresh'));assert.ok(!options().includes('stale-refresh'));
  render().find(node=>node.type==='button').props.onClick();assert.equal(modelRequests.length,6);
  hooks.unmount();const before=hooks.writes();
  modelRequests[5].resolve([{id:'after-unmount',label:'Late'}]);await tick();assert.equal(hooks.writes(),before);
 }finally{hooks.close();}
});

test('Groq settings retain the existing key and support masked bulk add and removal', () => {
 const hooks = setupHooks();
 let settings = { aiProvider: 'groq', groqKey: 'gsk_existing-test', aiModel: '' };
 const updateSettings = patch => { settings = { ...settings, ...patch }; };
 const render = () => hooks.render(() => {
  const field = nodes(AiServiceFields({ settings, updateSettings, groqKeyPool: true }))
    .find(node => node.type?.name === 'GroqKeysFields');
  return field.type(field.props);
 });
 const button = (tree, label) => tree.find(node => node.type === 'button' && node.props.children === label);
 try {
  const initial = render();
  const input = initial.find(node => node.type === 'input');
  assert.equal(input.props.type, 'password');
  assert.equal(input.props.value, '');
  assert.ok(button(initial, 'settingsAi.groqAddKeys').props.disabled);
  input.props.onPaste({
   clipboardData: { getData: () => 'gsk_new-test\r\ngsk_existing-test\ngsk_other-test' },
   currentTarget: { selectionStart: 0, selectionEnd: 0 }, preventDefault() {},
  });
  button(render(), 'settingsAi.groqAddKeys').props.onClick();
  assert.equal(settings.groqKey, 'gsk_existing-test\ngsk_new-test\ngsk_other-test');
  assert.equal(render().find(node => node.type === 'input').props.value, '');
  button(render(), 'settingsAi.groqRemove').props.onClick();
  assert.equal(settings.groqKey, 'gsk_new-test\ngsk_other-test');
 } finally { hooks.unmount(); hooks.close(); }
});

test('local setup detects models and disables unverified downloads', async t => {
 const hooks = setupHooks();
 t.mock.method(globalThis, 'fetch', async url => {
  assert.equal(url, 'http://127.0.0.1:11434/api/tags');
  return Response.json({ models: [{ name: 'qwen2.5:7b' }] });
 });
 modelStore.updateSettings = patch => { modelStore.settings = { ...modelStore.settings, ...patch }; };
 const setup = resolveLocalAiSetup();
 hooks.reset();
 const render = () => hooks.render(setup);
 try {
  render().find(node => node.props.children === 'localAi.check').props.onClick();
  await tick();
  const choices = render();
  assert.equal(choices.filter(node => node.props.children === 'localAi.setup' && node.props.disabled).length, 3);
  choices.find(node => node.props.children === 'localAi.useDownloaded').props.onClick();
  await tick();
  assert.equal(modelStore.settings.aiProvider, 'ollama');
  assert.equal(modelStore.settings.aiModel, 'qwen2.5:7b');
  assert.ok(render().some(node => node.props.children === 'localAi.active'));
 } finally { hooks.unmount(); hooks.close(); }
});

test('local setup shows hardware advice before Ollama is installed', async t => {
 const hooks = setupHooks();
 const previousWindow = globalThis.window;
 globalThis.window = { crypto };
 t.after(() => { globalThis.window = previousWindow; });
 mockIPC((command, args) => {
  if (command === 'ollama_local_request' && args.route === '/api/tags') throw Error('Ollama is not running');
  assert.equal(command, 'ollama_hardware_report');
  return {
   hardware: { ramBytes: 64 * 2 ** 30, freeRamBytes: 10 * 2 ** 30, freeDiskBytes: 100 * 2 ** 30, vramBytes: 0, unifiedMemory: false },
   models: [{ id: 'qwen3.5:9b-q4_K_M', fit: 'memory', diskBytesNeeded: 10 * 2 ** 30 }],
  };
 });
 const setup = resolveLocalAiSetup();
 hooks.reset();
 const render = () => hooks.render(setup);
 try {
  render().find(node => node.props.children === 'localAi.check').props.onClick();
  await tick();
  const choices = render();
  assert.ok(choices.some(node => node.props.children === 'localAi.install'));
  assert.ok(choices.some(node => Array.isArray(node.props.children) && node.props.children.includes('localAi.fit.memory')));
  assert.equal(choices.filter(node => node.props.children === 'localAi.setup' && node.props.disabled).length, 4);
 } finally { hooks.unmount(); hooks.close(); }
});

test('selecting Ollama exposes its catalog immediately and only checks availability', async t => {
 const hooks = setupHooks();
 modelStore.settings = { aiProvider: 'ollama', aiModel: 'qwen2.5:7b', ollamaUrl: 'http://127.0.0.1:11434' };
 const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('Ollama is not running'); });
 const panel = nodes(SettingsAiPanel());
 const setup = panel.find(node => node.type?.name === 'LocalAiSetup');
 const fields = panel.find(node => node.type?.name === 'AiServiceFields');
 hooks.reset();
 const renderSetup = () => hooks.render(() => setup.type(setup.props));
 try {
  const picker = nodes(fields.type(fields.props)).find(node => node.type === ModelPicker);
  const button = hooks.render(() => ModelPicker(picker.props)).find(node => node.props.children === 'localAi.browse');
  assert.ok(button);
  hooks.reset();
  const initial = renderSetup();
  assert.ok(initial.some(node => node.props.id === button.props['aria-controls']));
  assert.ok(initial.some(node => Array.isArray(node.props.children) && node.props.children.includes('Qwen 3.5 9B')));
  await tick();
  const choices = renderSetup();
  assert.ok(choices.some(node => node.props.children === 'localAi.install'));
  assert.equal(choices.filter(node => node.props.children === 'localAi.setup' && node.props.disabled).length, 3);
  assert.ok(choices.some(node => node.props.children === 'localAi.active' && node.props.disabled));
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), ['http://127.0.0.1:11434/api/tags']);
 } finally { hooks.unmount(); hooks.close(); }
});

test('the desktop can open the Ollama model folder and report a missing directory', async () => {
 const hooks = setupHooks();
 const previousWindow = globalThis.window;
 const setup = resolveLocalAiSetup();
 hooks.reset();
 const render = () => hooks.render(setup);
 const button = () => render().find(node => node.props.children === 'localAi.openModelFolder');
 const toasts = [];
 modelStore.pushToast = (text, tone) => toasts.push({ text, tone });
 let result = true;
 let opened = 0;
 try {
  assert.equal(button(), undefined);
  globalThis.window = { crypto };
  mockIPC((command, args) => {
   assert.equal(command, 'ollama_open_model_folder');
   assert.deepEqual(args, {});
   opened++;
   if (result instanceof Error) throw result;
   return result;
  });
  button().props.onClick();
  await tick();
  assert.equal(opened, 1);
  assert.deepEqual(toasts, []);
  result = false;
  button().props.onClick();
  await tick();
  result = new Error('Unable to start file manager');
  button().props.onClick();
  await tick();
  assert.deepEqual(toasts, [
   { text: 'localAi.modelFolderMissing', tone: 'info' },
   { text: 'localAi.openModelFolderFailed', tone: 'error' },
  ]);
 } finally { hooks.unmount(); hooks.close(); globalThis.window = previousWindow; }
});

test('a completed local download refreshes the installed model picker', async () => {
 const hooks = setupHooks();
 const installed = 'qwen3.5:9b-q4_K_M';
 modelStore.settings = { aiProvider: 'ollama', aiModel: 'qwen2.5:7b', ollamaUrl: 'http://127.0.0.1:11434' };
 let localModelsVersion = 0;
 const render = () => hooks.render(() => ModelPicker({ settings: modelStore.settings, onModelChange: () => {}, localModelsVersion }));
 try {
  render();
  modelRequests[0].resolve([{ id: 'qwen2.5:7b', label: 'qwen2.5:7b' }]);
  await tick();
  modelStore.settings.aiModel = installed;
  localModelsVersion++;
  render();
  modelRequests[1].resolve([{ id: installed, label: installed }]);
  await tick();
  assert.ok(render().some(node => node.type === 'option' && node.props.value === installed));
 } finally { hooks.unmount(); hooks.close(); }
});

test('deleting the active local model requires confirmation, clears its selection and reloads the list', async t => {
 const hooks = setupHooks();
 let confirmed = false;
 let names = ['qwen2.5:7b', 'custom-model:latest'];
 let deletes = 0;
 let refreshes = 0;
 modelStore.settings = { aiProvider: 'ollama', ollamaUrl: 'http://localhost:11434/', aiModel: names[0] };
 modelStore.updateSettings = patch => { modelStore.settings = { ...modelStore.settings, ...patch }; };
 modelStore.pushToast = () => {};
 modelStore.requestConfirm = async dialog => {
  assert.equal(dialog.description, 'localAi.deleteActiveHint');
  assert.equal(dialog.tone, 'danger');
  return confirmed;
 };
 t.mock.method(globalThis, 'fetch', async (url, options) => {
  if (url.endsWith('/api/tags')) return Response.json({ models: names.map(name => ({ name })) });
  assert.equal(url, 'http://127.0.0.1:11434/api/delete');
  assert.equal(options.method, 'DELETE');
  assert.deepEqual(JSON.parse(options.body), { model: 'qwen2.5:7b' });
  deletes++;
  if (deletes === 1) return new Response(null, { status: 503 });
  names = names.slice(1);
  return new Response(null, { status: 200 });
 });
 const setup = nodes(SettingsAiPanel()).find(node => node.type?.name === 'LocalAiSetup').type;
 hooks.reset();
 const onModelsChanged = () => { refreshes++; };
 const render = () => hooks.render(() => setup({ autoCheck: true, onModelsChanged }));
 const deleteButtons = () => render().filter(node => node.props.children === 'localAi.delete');
 try {
  render();
  await tick();
  assert.equal(deleteButtons().length, 2);
  deleteButtons()[0].props.onClick();
  await tick();
  assert.equal(deletes, 0);
  assert.equal(modelStore.settings.aiModel, 'qwen2.5:7b');
  confirmed = true;
  deleteButtons()[0].props.onClick();
  await tick();
  assert.equal(modelStore.settings.aiModel, 'qwen2.5:7b');
  assert.equal(refreshes, 0);
  assert.equal(deleteButtons().length, 2);
  deleteButtons()[0].props.onClick();
  await tick();
  assert.equal(deletes, 2);
  assert.equal(modelStore.settings.aiModel, '');
  assert.equal(refreshes, 1);
  assert.equal(deleteButtons().length, 1);
 } finally { hooks.unmount(); hooks.close(); }
});

test('provider options include icons and support keyboard selection without resetting the current model on dismiss', () => {
 const hooks = setupHooks();
 const savedDocument = globalThis.document;
 globalThis.document = { addEventListener() {}, removeEventListener() {}, getElementById() { return null; } };
 let settings = { aiProvider: 'ollama', aiModel: 'qwen2.5:7b' };
 const updateSettings = patch => { settings = { ...settings, ...patch }; };
 const render = () => hooks.render(() => {
  const select = nodes(AiServiceFields({ settings, updateSettings })).find(node => node.type?.name === 'AiProviderSelect');
  return select.type(select.props);
 });
 const combo = () => render().find(node => node.props.role === 'combobox');
 const key = name => combo().props.onKeyDown({ key: name, preventDefault() {}, stopPropagation() {} });
 try {
  key('ArrowDown');
  const options = render().filter(node => node.props.role === 'option');
  assert.equal(options.length, 9);
  assert.ok(options.every(option => nodes(option).some(node => node.type?.name === 'ProviderIcon')));
  key('Escape');
  assert.equal(combo().props['aria-expanded'], false);
  assert.equal(settings.aiModel, 'qwen2.5:7b');
  key('Home'); key('ArrowDown'); key('Enter');
  assert.equal(settings.aiProvider, 'openai');
  assert.equal(settings.aiModel, '');
 } finally { hooks.unmount(); hooks.close(); globalThis.document = savedDocument; }
});

test('importing and removing Vertex JSON preserves the Express key', async () => {
 const hooks = setupHooks();
 const apiKey = 'AQ.vertex-test-key';
 const serviceAccountJson = JSON.stringify({
  type: 'service_account', project_id: 'crm-project', client_email: 'crm@crm-project.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n',
 });
 let settings = { aiProvider: 'vertex', vertexCredential: apiKey, aiModel: '' };
 const updateSettings = patch => { settings = { ...settings, ...patch }; };
 const render = () => hooks.render(() => {
  const vertex = nodes(AiServiceFields({ settings, updateSettings })).find(node => node.type?.name === 'VertexFields');
  return vertex.type(vertex.props);
 });
 const authMethod = tree => tree.find(node => node.type === 'select'
  && nodes(node).some(option => option.type === 'option' && option.props.value === 'service_account'));
 try {
  const input = render().find(node => node.type === 'input' && node.props.type === 'file');
  input.props.onChange({ target: { files: [{ size: serviceAccountJson.length, text: async () => serviceAccountJson }] } });
  await tick();
  assert.equal(authMethod(render()).props.value, 'express');
  assert.equal(JSON.parse(settings.vertexCredential).apiKey, apiKey);
  authMethod(render()).props.onChange({ target: { value: 'service_account' } });
  assert.equal(authMethod(render()).props.value, 'service_account');
  assert.equal(JSON.parse(settings.vertexCredential).serviceAccountJson, serviceAccountJson);
  render().find(node => node.type === 'button' && node.props.children === 'settingsAi.vertexRemove').props.onClick();
  assert.equal(settings.vertexCredential, apiKey);
  assert.equal(authMethod(render()), undefined);

  settings.vertexCredential = serviceAccountJson;
  render().find(node => node.type?.name === 'SecretInput').props.onChange(apiKey);
  assert.equal(authMethod(render()).props.value, 'service_account');
  assert.equal(JSON.parse(settings.vertexCredential).serviceAccountJson, serviceAccountJson);
 } finally { hooks.unmount(); hooks.close(); }
});

test('Vertex pulls models on demand and requires a new choice if the saved model is unavailable',async()=>{
 const hooks=setupHooks();
 let settings={aiProvider:'vertex',vertexCredential:'first-key',aiModel:'gemini-unavailable'};
 const updateSettings=patch=>{settings={...settings,...patch};};
 const render=()=>hooks.render(()=>{
  const fields=AiServiceFields({settings,updateSettings});
  const vertex=nodes(fields).find(node=>typeof node.type==='function'&&node.type.name==='VertexFields');
  return vertex.type(vertex.props);
 });
 const button=(tree,label)=>tree.find(node=>node.type==='button'&&node.props.children===label);
 try {
  const initial=render();
  const file=initial.find(node=>node.type==='input'&&node.props.type==='file');
  assert.equal(file.props.className,'hidden');
  let opened=false;file.props.ref.current={click(){opened=true;}};
  button(initial,'contactImport.chooseFile').props.onClick();
  assert.ok(opened);
  assert.equal(modelRequests.length,0);

  button(initial,'settingsAi.vertexLoadModels').props.onClick();
  assert.equal(modelRequests[0].key,'first-key');
  modelRequests[0].resolve(['gemini-available']);await tick();
  const loaded=render();
  assert.deepEqual(loaded.filter(node=>node.type==='option').map(node=>node.props.value),['','gemini-available']);
  assert.ok(button(loaded,'settingsAi.vertexVerify').props.disabled);
  assert.equal(settings.aiModel,'gemini-unavailable');
  loaded.find(node=>node.type==='select').props.onChange({target:{value:'gemini-available'}});
  assert.equal(settings.aiModel,'gemini-available');

  button(render(),'settingsAi.vertexLoadModels').props.onClick();
  settings={...settings,vertexCredential:'second-key'};render();
  assert.ok(modelRequests[1].signal.aborted);
  modelRequests[1].resolve(['gemini-stale']);await tick();
  assert.ok(render().find(node=>node.type==='select').props.disabled);
  assert.ok(!render().find(node=>node.type==='option'&&node.props.value==='gemini-stale'));
 }finally{hooks.unmount();hooks.close();}
});

test('LocalAiSetup only renders when aiProvider is ollama', () => {
 const hooks = setupHooks();
 try {
  for (const provider of ['mock', 'openai', 'groq', 'openrouter', 'gemini', 'vertex', 'muse', 'custom']) {
   modelStore.settings = { ...modelStore.settings, aiProvider: provider };
   const setup = nodes(SettingsAiPanel()).find(node => node.type?.name === 'LocalAiSetup');
   assert.equal(setup, undefined, `LocalAiSetup should be hidden for ${provider}`);
  }
  modelStore.settings = { ...modelStore.settings, aiProvider: 'ollama' };
  const setup = nodes(SettingsAiPanel()).find(node => node.type?.name === 'LocalAiSetup');
  assert.ok(setup, 'LocalAiSetup should render for ollama');
  assert.equal(setup.props.autoCheck, true);
 } finally { hooks.unmount(); hooks.close(); }
});
