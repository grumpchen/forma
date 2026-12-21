import test from 'node:test';
import assert from 'node:assert/strict';
import {act,createElement} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createServer} from 'vite';

test('OpenAI voice requires explicit audio review and separate image submission',async()=>{
 const {window}=new JSDOM('<div id="root"></div>',{pretendToBeVisual:true});
 const vite=await createServer({server:{middlewareMode:true,hmr:false},optimizeDeps:{noDiscovery:true},plugins:[{
  name:'voice-test',enforce:'pre',resolveId(id){if(id==='./platform/assistant.ts')return '\0assistant'},
  load(id){if(id==='\0assistant')return 'export const transcribeFreefall=(...args)=>window.transcribe(...args);export const askFreefallVision=()=>window.asks++'}
 }]});
 let stops=0,root;
 const stream={getTracks:()=>[{stop(){stops++}}]};
 class Recorder{
  static isTypeSupported(type){return type==='audio/webm;codecs=opus'}
  start(){this.state='recording'}
  stop(){this.state='inactive';this.ondataavailable({data:new Blob(['abc'])});queueMicrotask(()=>this.onstop())}
 }
 const globals={window,document:window.document,navigator:window.navigator,MediaRecorder:Recorder,IS_REACT_ACT_ENVIRONMENT:true};
 const previous=Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
 try{
  for(const [key,value] of Object.entries(globals))Object.defineProperty(globalThis,key,{value,configurable:true});
  window.navigator.mediaDevices={getUserMedia:async()=>stream};
  window.asks=0;
  const sent=[];
  window.transcribe=async audio=>{sent.push(audio);return 'question'};
  const {default:Vision}=await vite.ssrLoadModule('/src/FreefallVision.tsx');
  root=createRoot(document.querySelector('#root'));
  const render=provider=>act(async()=>root.render(createElement(Vision,{selection:{provider,ready:true},snapshot:()=>'/9j/',zh:false})));
  const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent.includes(text));
  const click=text=>act(async()=>button(text).click());
  await render('chatgpt');await click('Review');
  assert.equal(button('Record voice'),undefined);
  await render('openai');
  await click('Record voice');await click('Stop recording');
  assert.equal(stops,1);assert.ok(document.querySelector('audio'));
  assert.ok(document.querySelector('textarea').disabled);
  assert.deepEqual(sent,[]);
  await click('Send audio');
  assert.deepEqual(sent,['YWJj']);assert.equal(window.asks,0);
  assert.equal(document.querySelector('textarea').value,'question');
  await click('Record voice');assert.ok(button('Send image').disabled);
  await act(async()=>window.dispatchEvent(new window.Event('pagehide')));
  assert.equal(stops,2);
  let finishTranscription,requestSignal;
  window.transcribe=(_,signal)=>{requestSignal=signal;return new Promise(resolve=>{finishTranscription=resolve})};
  await click('Record voice');await click('Stop recording');await click('Send audio');
  await click('Cancel and discard');
  assert.equal(requestSignal.aborted,true);
  await act(async()=>finishTranscription('late text'));
  assert.equal(document.querySelector('textarea').value,'question');
  assert.equal(document.querySelector('audio'),null);
  assert.equal(window.asks,0);
  let resolve;
  navigator.mediaDevices.getUserMedia=()=>new Promise(r=>resolve=r);
  await click('Record voice');
  await act(async()=>root.unmount());root=null;
  resolve(stream);await Promise.resolve();
  assert.equal(stops,4);
 }finally{
  if(root)await act(async()=>root.unmount());
  await vite.close();window.close();
  for(const [key,value] of previous){if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key]}
 }
});
