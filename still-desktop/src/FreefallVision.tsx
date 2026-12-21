import FreefallVoice from './FreefallVoice.tsx';
import {useLayoutEffect,useRef,useState} from 'react';
import {askFreefallVision,type VisionSelection} from './platform/assistant.ts';

export default function FreefallVision({selection,zh,snapshot}:{
  selection:VisionSelection;zh:boolean;snapshot:()=>string|null;
}){
  const [image,setImage]=useState<string|null>(null);
  const [question,setQuestion]=useState('');
  const [answer,setAnswer]=useState('');
  const [error,setError]=useState('');
  const [voice,setVoice]=useState(false);
  const [pending,setPending]=useState(false);
  const request=useRef<AbortController|null>(null);
  useLayoutEffect(()=>()=>request.current?.abort(),[]);
  const {provider,ready,label,model}=selection;
  if(provider==='deepseek'||!ready)return <small>{zh?'在 AI 设置中连接支持图片的模型即可提问。':'Connect a vision model in AI settings to ask about a frame.'}</small>;

  function review(){
    const frame=snapshot();
    setImage(frame);
    setError(frame?'':zh?'画面尚未就绪，请稍后重试。':'No frame yet. Try again in a moment.');
    setAnswer('');
  }
  async function ask(){
    if(voice||!image||!question.trim()||request.current)return;
    const controller=request.current=new AbortController();
    setPending(true);setError('');setAnswer('');
    try{
      const text=await askFreefallVision(selection,image,question,controller.signal);
      if(!controller.signal.aborted)setAnswer(text);
    }catch{
      if(!controller.signal.aborted)setError(zh?'未获得回答。请检查登录状态、模型的图片支持和网络，然后重试。':'No answer received. Check your connection, sign-in and model image support, then retry.');
    }finally{
      if(request.current===controller){
        request.current=null;
        if(!controller.signal.aborted)setPending(false);
      }
    }
  }
  function cancel(){
    request.current?.abort();request.current=null;setPending(false);
  }
  return <section style={{display:'grid',gap:8,overflowWrap:'anywhere'}} onKeyDown={e=>e.stopPropagation()}>
    {!image?<button type="button" onClick={review}>{zh?'截取一帧提问':'Review a frame'}</button>:<>
      <small>{zh?'确认后仅发送下图和问题至':'Only this still image and question will be sent to'} {label} · {model}</small>
      <img style={{width:'100%',maxHeight:'25vh',objectFit:'contain'}} alt={zh?'待发送的截图':'Snapshot for review'} src={'data:image/jpeg;base64,'+image}/>
      <textarea aria-label={zh?'关于截图的问题':'Question about this image'} placeholder={zh?'想了解什么？':'Ask about this image'} maxLength={1000}
        disabled={pending||voice} value={question} onInput={e=>{setQuestion(e.currentTarget.value);setAnswer('');setError('')}}/>
      {provider==='openai'&&!pending&&<FreefallVoice zh={zh} onBusy={setVoice} onText={text=>{
        const next=[question,text].filter(Boolean).join(' ');
        setAnswer('');
        if(next.length>1000){setError((zh?'合并后超过 1000 个字符。请手动复制所需内容。':'Combined text exceeds 1,000 characters. Copy the parts you need. ')+text);return}
        setQuestion(next);setError('');
      }}/>}
      <div className="assistant-row">
        {pending?<button type="button" onClick={cancel}>{zh?'取消请求':'Cancel request'}</button>:
          <button type="button" disabled={voice||!question.trim()} onClick={ask}>{zh?'发送截图和问题':'Send image and question'}</button>}
        <button type="button" disabled={pending||voice} onClick={()=>{setImage(null);setError('');setAnswer('');setQuestion('')}}>{zh?'丢弃截图':'Discard image'}</button>
      </div>
      <div role="status" style={{whiteSpace:'pre-wrap'}}>{pending?(zh?'正在分析…':'Analyzing…'):answer}</div>
    </>}
    {error&&<small role="alert">{error}</small>}
  </section>;
}
