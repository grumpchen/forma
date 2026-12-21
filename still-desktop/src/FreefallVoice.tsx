import {useLayoutEffect,useRef,useState} from 'react';
import {transcribeFreefall} from './platform/assistant.ts';

const mimeType='audio/webm;codecs=opus';
type Phase='idle'|'permission'|'recording'|'finishing'|'review'|'sending';

export default function FreefallVoice({zh,onBusy,onText}:{
  zh:boolean;onBusy:(busy:boolean)=>void;onText:(text:string)=>void;
}){
  const [phase,setPhase]=useState<Phase>('idle');
  const [error,setError]=useState('');
  const active=useRef<AbortController|null>(null);
  const recording=useRef<MediaRecorder|null>(null);
  const [clip,setClip]=useState<{url:string;blob:Blob}|null>(null);

  function discard(){
    active.current?.abort();
    active.current=null;
    setClip(null);setError('');setPhase('idle');onBusy(false);
  }
  useLayoutEffect(()=>{
    const hide=()=>{if(document.hidden)discard()};
    document.addEventListener('visibilitychange',hide);
    window.addEventListener('pagehide',discard);
    return ()=>{
      document.removeEventListener('visibilitychange',hide);
      window.removeEventListener('pagehide',discard);
      active.current?.abort();
    };
  },[]);

  function fail(){
    discard();
    setError(zh?'录音失败，请检查麦克风权限和 WebM 支持。':'Could not record. Check microphone permission and WebM support.');
  }
  function finish(){
    const recorder=recording.current;
    if(recorder?.state!=='recording')return;
    setPhase('finishing');
    try{recorder.stop()}catch{fail()}
  }
  async function start(){
    if(active.current||document.hidden)return;
    const {signal}=active.current=new AbortController();
    setError('');onBusy(true);setPhase('permission');
    try{
      if(!MediaRecorder.isTypeSupported(mimeType))throw new Error();
      const stream=await navigator.mediaDevices.getUserMedia({audio:true,video:false});
      let released=false;
      const release=()=>{
        if(released)return;
        released=true;
        stream.getTracks().forEach(track=>track.stop());
      };
      if(signal.aborted){release();return}
      signal.addEventListener('abort',release,{once:true});
      const recorder=recording.current=new MediaRecorder(stream,{mimeType,audioBitsPerSecond:64000});
      const chunks:Blob[]=[];
      const timer=window.setTimeout(finish,30000);
      const cleanup=()=>{
        window.clearTimeout(timer);
        recording.current=null;
        release();
      };
      signal.addEventListener('abort',()=>{
        if(recorder.state==='recording')recorder.stop();
        cleanup();
      },{once:true});
      recorder.onerror=()=>{if(!signal.aborted)fail()};
      recorder.ondataavailable=e=>{if(!signal.aborted)chunks.push(e.data)};
      recorder.onstop=()=>{
        if(signal.aborted)return;
        cleanup();
        const blob=new Blob(chunks,{type:mimeType});
        chunks.length=0;
        if(!blob.size||blob.size>2*1024*1024){fail();return}
        const url=URL.createObjectURL(blob);
        signal.addEventListener('abort',()=>URL.revokeObjectURL(url),{once:true});
        setClip({url,blob});setPhase('review');
      };
      recorder.start();
      setPhase('recording');
    }catch{if(!signal.aborted)fail()}
  }
  async function send(){
    const signal=active.current?.signal;
    if(!clip||!signal||phase!=='review')return;
    setError('');setPhase('sending');
    try{
      const bytes=new Uint8Array(await clip.blob.arrayBuffer());
      if(signal.aborted)return;
      let raw='';
      for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
      const text=(await transcribeFreefall(btoa(raw),signal)).trim();
      if(signal.aborted)return;
      if(!text)throw new Error();
      discard();onText(text);
    }catch(reason){
      if(signal.aborted)return;
      setPhase('review');
      const message=String(reason);
      if(/API key|authorize this key/i.test(message))
        setError(zh?'请在 AI 设置中重新连接 OpenAI API 密钥。':'Reconnect your OpenAI API key in AI settings.');
      else if(/quota|rate limit/i.test(message))
        setError(zh?'OpenAI 配额或速率已达上限，请检查账户或稍后重试。':'Check OpenAI billing or retry after the rate limit resets.');
      else if(/no speech|shorter|question limit/i.test(message))
        setError(zh?'未识别到语音或录音过长，请重新录制简短的问题。':'No speech detected or the clip is too long. Record a short question.');
      else setError(zh?'转写失败，请检查网络和转写模型权限后重试。':'Check your connection and access to the transcription model, then retry.');
    }
  }
  return <>
    {clip&&<audio controls style={{width:'100%'}} src={clip.url}/>}
    <div className="assistant-row" style={{flexWrap:'wrap'}}>
      {phase==='idle'&&<button type="button" onClick={start}>{zh?'录音（最多 30 秒）':'Record voice (up to 30 s)'}</button>}
      {phase==='permission'&&<small>{zh?'等待麦克风权限…':'Waiting for microphone access…'}</small>}
      {phase==='recording'&&<button type="button" onClick={finish}>{zh?'停止录音':'Stop recording'}</button>}
      {phase==='review'&&<button type="button" onClick={send}>{zh?'发送录音至 OpenAI 转写':'Send audio to OpenAI for transcription'}</button>}
      {phase==='sending'&&<small>{zh?'正在转写…':'Transcribing…'}</small>}
      {phase!=='idle'&&<button type="button" onClick={discard}>{zh?'取消并丢弃':'Cancel and discard'}</button>}
    </div>
    {error&&<small role="alert">{error}</small>}
  </>;
}
