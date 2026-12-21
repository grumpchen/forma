import {listen} from '@tauri-apps/api/event';
import FreefallShare from './FreefallShare.tsx';
import {useEffect,useRef,useState} from 'react';
import {geminiAssistant,type VisionSelection} from './platform/assistant.ts';

const messages={
  idle:['Check local tools before starting a test session.','请先检测本地工具，再启动测试会话。'],
  checking:['Checking Freefall…','正在检测 Freefall…'],
  missing:['Set FORMA_FREEFALL_CLI to the full Freefall CLI path and restart formā.','请将 FORMA_FREEFALL_CLI 设为 Freefall 命令行程序的完整路径，然后重启 formā。'],
  compatible:['MCP tools detected. Desktop control has not been tested.','已检测到 MCP 工具。尚未验证桌面控制。'],
  timeout:['Freefall did not respond within 10 seconds.','Freefall 未在 10 秒内响应。'],
  failed:['Check the CLI path and Freefall MCP version.','请检查命令行程序路径和 Freefall MCP 版本。'],
  starting:['Starting local engine…','正在启动本地引擎…'],
  connected:['Local test session connected.','本地测试会话已连接。'],
  stopping:['Stopping…','正在停止…'],
  stopped:['Local engine stopped.','本地引擎已停止。'],
  disconnected:['Connection lost. Stop the session and try again.','连接中断。请停止会话后重试。'],
};
type Status=keyof typeof messages;

export default function FreefallSettings({zh,busy,selection}:{zh:boolean;busy:boolean;selection:VisionSelection}){
  const [status,setStatus]=useState<Status>('idle');
  const owned=useRef(false);
  const generation=useRef(0);
  const active=status==='starting'||status==='connected'||status==='disconnected';
  const pending=status==='checking'||status==='stopping';

  useEffect(()=>()=> {
    generation.current++;
    if(owned.current)void geminiAssistant.freefallEngine('stop').catch(()=>{});
  },[]);

  useEffect(()=>{
    let closed=false;
    const subscription=listen('freefall-emergency-stop',()=>{
      if(closed||!owned.current)return;
      generation.current++;
      owned.current=false;
      setStatus('stopped');
    });
    // The existing status poll also detects native stops if events are unavailable.
    void subscription.catch(()=>{});
    return ()=>{closed=true;void subscription.then(unlisten=>unlisten()).catch(()=>{})};
  },[]);

  async function execute(action:'check'|'start'|'stop'|'status'){
    const id=++generation.current;
    if(action==='start')owned.current=true;
    if(action!=='status')setStatus(action==='check'?'checking':action==='start'?'starting':'stopping');
    try{
      const result=await (action==='check'?geminiAssistant.checkFreefall():geminiAssistant.freefallEngine(action));
      if(id!==generation.current)return;
      owned.current=result==='starting'||result==='connected';
      setStatus(result);
    }catch{
      if(id===generation.current)setStatus(owned.current?'disconnected':'failed');
    }
  }

  useEffect(()=>{
    if(status!=='starting'&&status!=='connected')return;
    let closed=false;
    let timer:number;
    const poll=async()=>{
      await execute('status');
      if(!closed)timer=window.setTimeout(poll,1000);
    };
    timer=window.setTimeout(poll,status==='starting'?250:1000);
    return ()=>{closed=true;window.clearTimeout(timer)};
  },[status]);

  return <section className="assistant-memory" aria-label="Freefall">
    <strong>Freefall</strong>
    <small>{zh?'窗口画面仅在本地共享。录音转写和截图提问分别确认后发送。连按两次 Esc 停止会话。':'Window sharing stays local. Confirm audio and image uploads separately. Press Esc twice to end the session.'}</small>
    <div className="assistant-row">
      {!active&&<button type="button" disabled={busy||pending} onClick={()=>execute('check')}>{zh?'检测 Freefall 接口':'Check Freefall connection'}</button>}
      {(status==='compatible'||status==='stopped')&&<button type="button" disabled={busy} onClick={()=>execute('start')}>{zh?'启动测试会话':'Start test session'}</button>}
      {(active||status==='stopping')&&<button type="button" disabled={pending} onClick={()=>execute('stop')}>{zh?'停止会话':'Stop session'}</button>}
    </div>
    <small role="status">{messages[status][zh?1:0]}</small>
    {status==='connected'&&<FreefallShare selection={selection} zh={zh} endSession={()=>void execute("stop")}/>}
  </section>;
}
