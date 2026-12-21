import {useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import FreefallVision from './FreefallVision.tsx';
import {geminiAssistant,type VisionSelection} from './platform/assistant.ts';

export default function FreefallShare({zh,endSession,selection}:{zh:boolean;endSession:()=>void;selection:VisionSelection}){
  const [state,setState]=useState<'idle'|'selecting'|'sharing'|'invalid'|'error'>('idle');
  const session=useRef<AbortController|null>(null);
  const preview=useRef<HTMLVideoElement>(null);
  const latest=useRef<string|null>(null);
  const sent=useRef(false);
  useLayoutEffect(()=>()=>session.current?.abort(),[]);

  function stop(next:'idle'|'invalid'|'error'='idle'){
    session.current?.abort();
    session.current=null;
    if(sent.current)endSession();
    setState(next);
  }

  async function start(){
    if(session.current)return;
    const controller=session.current=new AbortController();
    const {signal}=controller;
    setState('selecting');
    try{
      const stream=await navigator.mediaDevices.getDisplayMedia({
        audio:false,video:{displaySurface:'window',width:{max:1280},height:{max:720},frameRate:{max:1}}
      });
      const release=()=>stream.getTracks().forEach(track=>track.stop());
      if(signal.aborted){release();return}
      const video=preview.current;
      let timer:number|undefined;
      signal.addEventListener('abort',()=>{
        window.clearTimeout(timer);
        latest.current=null;
        release();
        if(video)video.srcObject=null;
      },{once:true});
      const [track]=stream.getVideoTracks();
      if(!video||stream.getTracks().length!==1||track?.getSettings().displaySurface!=='window'){
        stop('invalid');return;
      }
      const ended=()=>stop();
      track.addEventListener('ended',ended);
      signal.addEventListener('abort',()=>track.removeEventListener('ended',ended),{once:true});
      if(track.readyState!=='live'){stop();return}
      const failure=()=>stop('error');
      const hidden=()=>{if(document.hidden)stop()};
      document.addEventListener('visibilitychange',hidden);
      video.addEventListener('error',failure);
      signal.addEventListener('abort',()=>{
        video.removeEventListener('error',failure);
        document.removeEventListener('visibilitychange',hidden);
      },{once:true});
      if(document.hidden){stop();return}
      video.srcObject=stream;
      await video.play();
      if(signal.aborted)return;
      setState('sharing');
      const canvas=document.createElement('canvas');
      const context=canvas.getContext('2d');
      if(!context)throw new Error();
      async function send(){
        if(signal.aborted)return;
        try{
          if(track.readyState!=='live'||track.getSettings().displaySurface!=='window'){
            stop('invalid');return;
          }
          const {videoWidth:w,videoHeight:h}=video!;
          if(w&&h&&!track.muted&&video!.readyState>=2){
            const scale=Math.min(1,1280/w,720/h);
            canvas.width=Math.max(1,Math.floor(w*scale));
            canvas.height=Math.max(1,Math.floor(h*scale));
            context!.drawImage(video!,0,0,canvas.width,canvas.height);
            const jpeg=canvas.toDataURL('image/jpeg',0.75);
            if(!jpeg.startsWith('data:image/jpeg;base64,'))throw new Error();
            sent.current=true;
            const image=jpeg.split(',')[1];
            await geminiAssistant.freefallFrame(image);
            if(!signal.aborted)latest.current=image;
          }
          if(!signal.aborted)timer=window.setTimeout(send,1000);
        }catch{if(!signal.aborted)stop('error')}
      }
      void send();
    }catch(error){
      if(!signal.aborted)stop((error as Error)?.name==='NotAllowedError'?'idle':'error');
    }
  }

  if(state==='sharing'||state==='selecting')return createPortal(
    <aside data-app-panel-occlusion="" className="assistant-memory" style={{position:'fixed',zIndex:2147483647,bottom:16,right:16,width:'min(320px,85vw)',maxHeight:'85vh',overflowY:'auto',background:'#202329',color:'#fff',padding:12,borderRadius:12,pointerEvents:'auto'}}>
      <button type="button" style={{position:'sticky',top:0,zIndex:1}} onClick={()=>stop()}>{zh?'停止共享':'Stop sharing'}</button>
      <small>{state==='sharing'?(zh?'本地共享中 · 连按两次 Esc 停止':'Sharing locally · Press Esc twice to stop'):(zh?'请选择一个窗口':'Choose a window')}</small>
      <video muted playsInline ref={preview} style={{width:'100%',maxHeight:'24vh'}}/>
      {state==='sharing'&&<FreefallVision key={JSON.stringify([selection.provider,selection.model,selection.ready])}
        zh={zh} selection={selection} snapshot={()=>latest.current}/>}
    </aside>,document.body);
  return <>
    <div className="assistant-row"><button type="button" onClick={start}>{zh?'共享一个窗口':'Share one window'}</button></div>
    {state==='invalid'&&<small role="alert">{zh?'仅支持单个窗口，无法确认时会停止共享。':'Choose a single window. Sharing stops if its type cannot be verified.'}</small>}
    {state==='error'&&<small role="alert">{zh?'共享已停止，请检查窗口权限和本地连接。':'Sharing stopped. Check capture permissions and the local connection.'}</small>}
  </>;
}
