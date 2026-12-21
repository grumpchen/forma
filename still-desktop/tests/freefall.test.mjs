import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {createElement,act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {emit} from '@tauri-apps/api/event';
import {mockIPC,clearMocks} from '@tauri-apps/api/mocks';
import {createServer} from 'vite';
import {createWorkspace} from '../src/domain/workspaces.ts';

const vite=await createServer({server:{middlewareMode:true,hmr:false,watch:{ignored:['**/src-tauri/**']}},appType:'custom',optimizeDeps:{noDiscovery:true,entries:[]}});
after(()=>vite.close());
function setGlobal(key,value){Object.defineProperty(globalThis,key,{configurable:true,writable:true,value})}
test('Freefall requires explicit start, reports status and stops on exit',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost',pretendToBeVisual:true}),{window}=dom;
 const globals={window,document:window.document,navigator:window.navigator,localStorage:window.localStorage,HTMLElement:window.HTMLElement,Element:window.Element,Node:window.Node,MutationObserver:window.MutationObserver,IS_REACT_ACT_ENVIRONMENT:true,isTauri:true};
 const old=Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
 const calls=[];
 let root;
 try{
  for(const [key,value] of Object.entries(globals))setGlobal(key,value);
  window.HTMLElement.prototype.scrollTo=function(){};
  window.HTMLTextAreaElement.prototype.focus=function(){};
  window.__TAURI_INTERNALS__={};
  const settingsHost=window.document.createElement('div');
  window.document.body.append(settingsHost);
  let status='compatible';
  const actions=[];
  mockIPC((command,args)=>{
    if(command==='freefall_engine'){
      actions.push(args.action);
      return {start:'starting',status:'connected',stop:'stopped'}[args.action];
    }
    calls.push(command);
    if(command==='freefall_check')return status;
    if(command==='assistant_models')return [];
    return false;
  },{shouldMockEvents:true});
  const {default:AssistantPanel}=await vite.ssrLoadModule('/src/AssistantPanel.tsx');
  const workspace=createWorkspace('Daily',[]);
  root=createRoot(window.document.querySelector('#root'));
  await act(async()=>root.render(createElement(AssistantPanel,{settingsHost,workspace,workspaces:[workspace],trayItems:[],sidebarPlugins:[],open:true,close(){},dimensions:()=>({width:900,height:700})})));
  const check=[...settingsHost.querySelectorAll('button')].find(b=>b.textContent.includes('Freefall'));
  assert.equal(check?.type,'button');
  assert.ok(!calls.includes('freefall_check'));
  await act(async()=>check.click());
  assert.match(settingsHost.textContent,/MCP tools detected|已检测到 MCP/);
  assert.deepEqual(calls.filter(c=>c.startsWith('freefall_')),['freefall_check']);
  for(const [response,notice] of [
    ['timeout',/10/],
    ['missing',/FORMA_FREEFALL_CLI/],
    ['failed',/MCP version|MCP 版本/],
  ]){
    status=response;
    await act(async()=>check.click());
    assert.match(settingsHost.textContent,notice);
    assert.equal(check.disabled,false);
  }
  assert.deepEqual(actions,[]);
  status='compatible';
  await act(async()=>check.click());
  const button=pattern=>[...settingsHost.querySelectorAll('button')].find(b=>pattern.test(b.textContent));
  await act(async()=>button(/Start test session|启动测试会话/).click());
  await act(async()=>new Promise(resolve=>window.setTimeout(resolve,350)));
  assert.match(settingsHost.textContent,/Local test session connected|本地测试会话已连接/);
  const track=new EventTarget();
  let surface='monitor',stops=0;
  Object.assign(track,{readyState:'live',stop(){stops++},getSettings:()=>({displaySurface:surface})});
  window.navigator.mediaDevices={getDisplayMedia:async options=>{
    assert.equal(options.audio,false);
    return {getTracks:()=>[track],getVideoTracks:()=>[track]};
  }};
  const share=()=>button(/Share one window|共享一个窗口/).click();
  await act(async()=>share());
  assert.equal(stops,1);
  assert.ok(!calls.includes('freefall_frame'));
  surface='window';
  window.HTMLVideoElement.prototype.play=async function(){
    for(const [key,value] of Object.entries({videoWidth:2560,videoHeight:1440,readyState:3}))Object.defineProperty(this,key,{value});
  };
  window.HTMLCanvasElement.prototype.getContext=()=>({drawImage(){}});
  window.HTMLCanvasElement.prototype.toDataURL=function(type){
    assert.equal(type,'image/jpeg');assert.equal(this.width,1280);assert.equal(this.height,720);
    return 'data:image/jpeg;base64,/9j/2Q==';
  };
  await act(async()=>share());
  assert.equal(calls.filter(c=>c==='freefall_frame').length,1);
  const stop=[...window.document.querySelectorAll('button')].find(b=>/Stop sharing|停止共享/.test(b.textContent));
  await act(async()=>stop.click());
  assert.equal(stops,2);
  assert.equal(window.document.querySelector('video'),null);
  assert.match(settingsHost.textContent,/engine stopped|引擎已停止/);
  await act(async()=>button(/Start test session|启动测试会话/).click());
  await act(async()=>new Promise(resolve=>window.setTimeout(resolve,350)));
  await act(async()=>share());
  assert.equal(calls.filter(c=>c==='freefall_frame').length,2);
  await act(async()=>track.dispatchEvent(new Event('ended')));
  assert.equal(stops,3);
  assert.equal(window.document.querySelector('video'),null);
  assert.match(settingsHost.textContent,/engine stopped|引擎已停止/);
  await act(async()=>button(/Start test session|启动测试会话/).click());
  await act(async()=>new Promise(resolve=>window.setTimeout(resolve,350)));
  await act(async()=>share());
  assert.equal(calls.filter(c=>c==='freefall_frame').length,3);
  await act(async()=>emit('freefall-emergency-stop'));
  assert.equal(stops,4);
  assert.equal(window.document.querySelector('video'),null);
  assert.match(settingsHost.textContent,/engine stopped|引擎已停止/);
  await act(async()=>button(/Start test session|启动测试会话/).click());
  await act(async()=>new Promise(resolve=>window.setTimeout(resolve,350)));
  let finish;
  window.navigator.mediaDevices.getDisplayMedia=()=>new Promise(resolve=>{finish=resolve});
  await act(async()=>share());
  await act(async()=>root.unmount());
  root=null;
  finish({getTracks:()=>[track]});
  await Promise.resolve();
  assert.equal(stops,5);
  assert.equal(calls.filter(c=>c==='freefall_frame').length,3);
  assert.deepEqual(actions,['start','status','stop','start','status','stop','start','status','start','status','stop']);
 }finally{
  if(root)await act(async()=>root.unmount());clearMocks();dom.window.close();
  for(const [key,descriptor] of old){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key]}
 }
});

test('vision sends only the reviewed screenshot and question to the selected provider',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost',pretendToBeVisual:true});
 const {window}=dom;
 const globals={window,document:window.document,navigator:window.navigator,HTMLElement:window.HTMLElement,Element:window.Element,Node:window.Node,IS_REACT_ACT_ENVIRONMENT:true,isTauri:true};
 const old=Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
 let root;
 try{
  for(const [key,value] of Object.entries(globals))setGlobal(key,value);
  window.__TAURI_INTERNALS__={};
  const calls=[];
  let fail=false,tool=false,delayed=false,complete,cancelId;
  let pendingId;
  mockIPC((command,args)=>{
    if(command==='assistant_begin_request')return;
    if(command==='assistant_cancel_request'){cancelId=args.requestId;return}
    if(tool)return {kind:'tool_calls',calls:[]};
    if(delayed){
      pendingId=args.requestId;
      return new Promise(resolve=>{complete=resolve});
    }
    calls.push([command,args.request]);
    if(fail)throw new Error('test transport failure');
    const response={intent:'chat',reply:'Visible text',layout:[],actions:[]};
    return command==='assistant_chat'?response:{kind:'final',response};
  });
  const {default:Vision}=await vite.ssrLoadModule('/src/FreefallVision.tsx');
  const {askFreefallVision}=await vite.ssrLoadModule('/src/platform/assistant.ts');
  const selection={provider:'openai',model:'gpt-4o',label:'OpenAI',ready:true};
  let image='/9j/AQ==';
  root=createRoot(window.document.querySelector('#root'));
  await act(async()=>root.render(createElement(Vision,{zh:false,selection,snapshot:()=>image})));
  const click=async text=>act(async()=>[...window.document.querySelectorAll('button')].find(b=>b.textContent===text).click());
  await click('Review a frame');
  image='/9j/Ag==';
  const input=window.document.querySelector('textarea');
  await act(async()=>{
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set.call(input,'What is visible?');
    input.dispatchEvent(new window.Event('input',{bubbles:true}));
    input.dispatchEvent(new window.Event('change',{bubbles:true}));
  });
  assert.equal(calls.length,0);
  await click('Send image and question');
  assert.equal(calls.length,1);
  const [cmd,request]=calls[0];
  assert.equal(cmd,'assistant_chat');
  assert.equal(request.image,'/9j/AQ==');
  assert.equal(request.context,'');
  assert.equal(request.reply_only,true);
  assert.deepEqual(request.messages,[{role:'user',text:'What is visible?'}]);
  assert.match(window.document.body.textContent,/Visible text/);
  await click('Discard image');
  assert.equal(window.document.querySelector('img'),null);
  for(const provider of ['gemini','chatgpt','opencode']){
    await askFreefallVision({...selection,provider},image,'Describe',new AbortController().signal);
    const [command,wire]=calls.at(-1);
    assert.equal(command,provider==='chatgpt'?'chatgpt_plan_agent_turn':'assistant_chat');
    if(provider==='chatgpt')assert.equal(wire.freefall_vision,true);
    assert.equal(wire.image,image);
  }
  for(const options of [{provider:'deepseek'},{ready:false}]){
    await assert.rejects(askFreefallVision({...selection,...options},image,'Describe',new AbortController().signal));
  }
  assert.equal(calls.length,4);
  tool=true;
  await assert.rejects(askFreefallVision({...selection,provider:'chatgpt'},image,'Describe',new AbortController().signal),/tool request/);
  tool=false;delayed=true;
  const controller=new AbortController();
  const pending=askFreefallVision(selection,image,'Describe',controller.signal);
  await new Promise(resolve=>setTimeout(resolve,0));
  controller.abort();
  assert.ok(pendingId);
  assert.equal(cancelId,pendingId);
  complete({intent:'chat',reply:'Late reply',layout:[],actions:[]});
  await assert.rejects(pending,{name:'AbortError'});
  delayed=false;
  fail=true;
  await assert.rejects(askFreefallVision(selection,image,'Describe',new AbortController().signal));
 }finally{
  if(root)await act(async()=>root.unmount());
  clearMocks();window.close();
  for(const [key,descriptor] of old){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key]}
 }
});
