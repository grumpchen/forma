import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {createElement,act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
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
  await act(async()=>button(/Stop session|停止会话/).click());
  assert.match(settingsHost.textContent,/engine stopped|引擎已停止/);
  await act(async()=>button(/Start test session|启动测试会话/).click());
  await act(async()=>root.unmount());
  root=null;
  assert.deepEqual(actions,['start','status','stop','start','stop']);
 }finally{
  if(root)await act(async()=>root.unmount());clearMocks();dom.window.close();
  for(const [key,descriptor] of old){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key]}
 }
});
