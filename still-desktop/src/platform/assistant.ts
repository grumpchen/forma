import {invoke,isTauri} from '@tauri-apps/api/core';
import {captureWidget} from './capture.ts';
import {parseAssistantReply,type AssistantProvider,type AssistantReply,type ChatMessage} from '../domain/assistant.ts';
import {runAgentLoop,resumeAgentLoop,createAgentToolDispatcher,type AgentLoopOptions,type AgentLoopResult,type AgentToolCall,type AgentToolCallResult,type AgentToolExecution,type AgentToolHandler,type AgentToolDispatchResult} from '../domain/agentLoop.ts';
import type {AddNotesWidgetProposal,AssistantMemoryProposal,SafeWorkspaceActionProposal,StillWorkspaceToolRegistry} from '../domain/assistantTools.ts';

export type AssistantRequest = {provider:AssistantProvider;model:string;messages:ChatMessage[];context:string;reply_only?:boolean;mode_instructions?:string;image?:string;session_id?:string};
export type ProviderAgentMessage = {role:'user';content:string}|{role:'assistant';content?:string|null;tool_calls?:{id:string;type:'function';function:{name:string;arguments:string}}[];gemini_content?:unknown;plan_reasoning?:unknown}|{role:'tool';tool_call_id:string;content:string};
export type ProviderAgentCall = {id:string;name:string;input:unknown};
export type ProviderAgentTurn = {kind:'final';response:unknown}|{kind:'tool_calls';assistantMessage:ProviderAgentMessage;calls:ProviderAgentCall[]};
export type ProviderAgentProposal=AddNotesWidgetProposal|SafeWorkspaceActionProposal|AssistantMemoryProposal;
export type ProviderAgentOutcome = {status:'final';response:AssistantReply;answerClarification?:(answer:string,signal?:AbortSignal)=>Promise<ProviderAgentOutcome>}|{status:'awaiting_confirmation';proposal:ProviderAgentProposal;approve:()=>Promise<{execution:AgentToolExecution;resume:(signal?:AbortSignal)=>Promise<ProviderAgentOutcome>}>;decline:(signal?:AbortSignal)=>Promise<ProviderAgentOutcome>};

export function waitForAssistantRequest<T>(request:()=>Promise<T>,signal?:AbortSignal):Promise<T>{
  if(!signal)return request();
  if(signal.aborted)return Promise.reject(signal.reason);
  return new Promise<T>((resolve,reject)=>{
    const stop=()=>reject(signal.reason);
    signal.addEventListener('abort',stop,{once:true});
    Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return request();
    }).then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop));
  });
}

async function invokeAssistantRequest<T>(command:string,args:Record<string,unknown>,signal?:AbortSignal):Promise<T>{
  if(!signal)return invoke<T>(command,args);
  signal.throwIfAborted();
  const requestId=crypto.randomUUID();
  await invoke('assistant_begin_request',{requestId});
  const cancel=()=>{void invoke('assistant_cancel_request',{requestId}).catch(error=>console.error('Could not cancel the desktop AI request.',error));};
  signal.addEventListener('abort',cancel,{once:true});
  try{
    if(signal.aborted){cancel();signal.throwIfAborted();}
    return await invoke<T>(command,{...args,requestId});
  }finally{
    signal.removeEventListener('abort',cancel);
  }
}
const MAX_AGENT_TOOL_RESULT_CHARS=30_000;
const ASSISTANT_IMAGE_MAX_DIMENSION=2560;
const ASSISTANT_IMAGE_JPEG_QUALITY=0.92;
const ASSISTANT_IMAGE_MAX_BASE64_LENGTH=2_800_000;
type ChatgptPlanStatus={connected:boolean;email:string|null};
type ChatgptPlanModel={slug:string;display_name:string};
export const chatgptPlan = {
  status:()=>invoke<ChatgptPlanStatus>('chatgpt_plan_status'),
  connect:()=>invoke<ChatgptPlanStatus>('chatgpt_plan_connect'),
  disconnect:()=>invoke<boolean>('chatgpt_plan_disconnect'),
  models:()=>invoke<ChatgptPlanModel[]>('chatgpt_plan_models'),
};
export async function transcribeFreefall(audio:string,signal:AbortSignal):Promise<string>{
  const text=await invokeAssistantRequest<string>('freefall_transcribe',{audio},signal);
  signal.throwIfAborted();
  if(typeof text!=='string'||!text.trim()||text.length>1000)throw new Error('Invalid transcript.');
  return text.trim();
}

export type VisionSelection={provider:AssistantProvider;model:string;label:string;ready:boolean};

export async function askFreefallVision(selection:VisionSelection,image:string,question:string,signal:AbortSignal){
  const {provider,model,ready}=selection;
  const prompt=question.trim();
  if(!ready||!model||provider==='deepseek'||!prompt||prompt.length>1000||!image.startsWith('/9j/')||image.length>ASSISTANT_IMAGE_MAX_BASE64_LENGTH)
    throw new Error('A connected vision model, JPEG and question are required.');
  const session_id=crypto.randomUUID();
  let reply:AssistantReply;
  if(provider==='chatgpt'){
    const turn=await invokeAssistantRequest<ProviderAgentTurn>('chatgpt_plan_agent_turn',{request:{
      provider:'openai',model,session_id,freefall_vision:true,image,messages:[{role:'user',content:prompt}]
    }},signal);
    if(turn.kind!=='final')throw new Error('Unexpected tool request.');
    reply=parseAssistantReply(turn.response);
  }else{
    reply=await geminiAssistant.send({provider,model,session_id,image,context:'',reply_only:true,
      messages:[{role:'user',text:prompt}]},signal);
  }
  signal.throwIfAborted();
  if(!reply.reply.trim()||reply.intent==='workspace_action'||reply.intent==='layout'||reply.actions.length||reply.layout.length||
    reply.workbenchActions?.length||reply.fileProposals?.length||reply.libraryProposal||reply.calendarProposals?.length)
    throw new Error('Expected a read-only answer.');
  return reply.reply;
}

export const geminiAssistant = {
  available:isTauri(),
  freefallFrame:(image:string)=>invoke<void>("freefall_frame",{image}),
  freefallEngine:(action:'start'|'stop'|'status')=>invoke<'starting'|'connected'|'stopped'|'timeout'|'failed'|'missing'>('freefall_engine',{action}),
  checkFreefall:()=>invoke<'missing'|'compatible'|'timeout'|'failed'>('freefall_check'),
  diagnosticLog:(enabled:boolean,event?:unknown)=>invoke<void>('assistant_diagnostic_log',{enabled,event:event??null}),
  configured:(provider:AssistantProvider)=>invoke<boolean>('assistant_configured',{provider}),
  models:(provider:AssistantProvider)=>invoke<string[]>('assistant_models',{provider}),
  keySetup:(provider:AssistantProvider)=>invoke<void>('assistant_key_setup',{provider}),
  setKey:(provider:AssistantProvider,key:string)=>invoke<string[]>('assistant_set_key',{provider,key}),
  async send(request:AssistantRequest,signal?:AbortSignal){return parseAssistantReply(await invokeAssistantRequest<unknown>('assistant_chat',{request},signal));},
  async agentTurn(request:{provider:AssistantProvider;model:string;messages:ProviderAgentMessage[];session_id:string;image?:string;mode_instructions?:string;enable_add_widget_tool?:boolean;enable_safe_workspace_action_tool?:boolean;enable_assistant_memory_tool?:boolean},signal?:AbortSignal){
    const turn=request.provider==='chatgpt'
      ? await invokeAssistantRequest<ProviderAgentTurn>('chatgpt_plan_agent_turn',{request:{...request,provider:'openai'}},signal)
      : await invokeAssistantRequest<ProviderAgentTurn>('assistant_agent_turn',{request},signal);
    return turn.kind==='final'?{kind:'final' as const,response:parseAssistantReply(turn.response)}:turn;
  },
};

/** Use the same scoped native system-volume command as the top-bar control. */
export async function setSystemVolume(percent:number):Promise<number>{
  if(!Number.isInteger(percent)||percent<0||percent>100)throw new Error('Choose a volume from 0 to 100 percent.');
  if(!isTauri())throw new Error('System volume control requires the Windows desktop app.');
  const result=await invoke<{percent:number;muted:boolean}>('system_volume',{percent});
  if(!result||!Number.isInteger(result.percent)||result.percent<0||result.percent>100)throw new Error('formā could not confirm the system volume change. Check the current volume before retrying.');
  return result.percent;
}

export async function runProviderAgent(options:{provider:AssistantProvider;model:string;messages:ProviderAgentMessage[];sessionId:string;image?:string;captureImage?:()=>Promise<string>;modeInstructions?:string;inspectWorkspace?:()=>unknown|Promise<unknown>;readFiles?:AgentToolHandler;deleteFile?:AgentToolHandler;organizeFiles?:AgentToolHandler;validateWorkspace?:()=>void;toolRegistry?:StillWorkspaceToolRegistry;enableSafeWorkspaceActionTool?:boolean;enableAssistantMemoryTool?:boolean;legacyNotesTool?:boolean;signal?:AbortSignal;autoApply?:(proposal:ProviderAgentProposal)=>boolean;onApplied?:(execution:AgentToolExecution,proposal:ProviderAgentProposal)=>void}):Promise<ProviderAgentOutcome>{
  let oversizedWorkspaceResult=false,memoryToolUsed=false,currentImage=options.image;
  const inspectWorkspace:AgentToolHandler=async(input:unknown):Promise<AgentToolDispatchResult>=>{
    const registered=options.toolRegistry?.tools.inspect_workspace;
    if(registered){
      const result=await registered(input);
      if(result.status==='succeeded'&&!currentImage&&options.captureImage)currentImage=await options.captureImage();
      if(result.status==='succeeded'&&JSON.stringify(result).length>MAX_AGENT_TOOL_RESULT_CHARS){oversizedWorkspaceResult=true;return {status:'failed',mutation:'none',error:'The current workspace context is too large for the agent preview. Select fewer widgets or use the standard assistant mode.'}}
      return result;
    }
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length) return {status:'failed',mutation:'none',error:'inspect_workspace takes no arguments.'};
    if(!options.inspectWorkspace)return {status:'failed',mutation:'none',error:'Workspace inspection is unavailable.'};
    const result=await options.inspectWorkspace?.();
    if(JSON.stringify({status:'succeeded',mutation:'none',result}).length>MAX_AGENT_TOOL_RESULT_CHARS){oversizedWorkspaceResult=true;return {status:'failed',mutation:'none',error:'The current workspace context is too large for the agent preview. Select fewer widgets or use the standard assistant mode.'}}
    return {status:'succeeded',mutation:'none',result};
  };
  const enableNotesOnlyTool=!!options.toolRegistry&&options.legacyNotesTool===true;
  const registeredAddWidget=options.toolRegistry?.tools.add_widget;
  const addWidget:AgentToolHandler=async input=>{return registeredAddWidget?registeredAddWidget(input):{status:'failed',mutation:'none',error:'Adding a Notes widget is unavailable.'}};
  const registeredSafeAction=options.toolRegistry?.tools.propose_workspace_action;
  const safeAction:AgentToolHandler=async input=>{return registeredSafeAction?registeredSafeAction(input):{status:'failed',mutation:'none',error:'Workspace actions are unavailable.'}};
  const registeredMemory=options.toolRegistry?.tools.propose_assistant_memory;
  const proposeMemory:AgentToolHandler=async input=>{if(memoryToolUsed)return {status:'failed',mutation:'none',error:'Only one assistant memory item may be proposed in a user turn.'};return registeredMemory?registeredMemory(input):{status:'failed',mutation:'none',error:'Saving assistant memory is unavailable.'}};
  // The wider action tool remains separately opted-in and confirmation-gated.
  const tools:Readonly<Record<string,AgentToolHandler>>=options.toolRegistry?{inspect_workspace:inspectWorkspace,...(enableNotesOnlyTool?{add_widget:addWidget}:{}),...(options.enableSafeWorkspaceActionTool?{propose_workspace_action:safeAction,read_files:options.readFiles??(async()=>({status:'failed',mutation:'none',error:'Files access is unavailable.'})),delete_file:options.deleteFile??(async()=>({status:'failed',mutation:'none',error:'File deletion is unavailable.'})),organize_files:options.organizeFiles??(async()=>({status:'failed',mutation:'none',error:'File organization is unavailable.'}))}:{}),...(options.enableAssistantMemoryTool?{propose_assistant_memory:proposeMemory}:{})}: {inspect_workspace:inspectWorkspace};
  const dispatcher=createAgentToolDispatcher(tools);
  const latestRequest=[...options.messages].reverse().find(message=>message.role==='user')?.content??'';
  const movingFiles=/\bmove\b[\s\S]*\b(?:files?|folder|directory)\b|(?:移动|移到|移入)[\s\S]*(?:文件|目录)/i.test(latestRequest);
  let checkedFolderOnlyCompletion=false;
  const appendToolRound=(history:readonly ProviderAgentMessage[],assistantMessage:ProviderAgentMessage,results:readonly AgentToolCallResult[]):ProviderAgentMessage[]=>[
    ...history,assistantMessage,...results.map(item=>({role:'tool' as const,tool_call_id:item.toolCallId,content:JSON.stringify(item.execution)})),
  ];
  const loopOptions:AgentLoopOptions<ProviderAgentMessage,AssistantReply>={
    history:options.messages,
    signal:options.signal,
    maxSteps: options.enableSafeWorkspaceActionTool ? 16 : undefined,
    requestModel: async (history,signal) => {
      if (oversizedWorkspaceResult) throw new Error('The current workspace context is too large for the agent preview. Select fewer widgets or use the standard assistant mode.');
      const request = (modeInstructions=options.modeInstructions) => waitForAssistantRequest(()=>geminiAssistant.agentTurn({provider:options.provider,model:options.model,messages:[...history],session_id:options.sessionId,image:currentImage,mode_instructions:modeInstructions,enable_add_widget_tool:enableNotesOnlyTool,enable_safe_workspace_action_tool:!!options.enableSafeWorkspaceActionTool,enable_assistant_memory_tool:!!options.enableAssistantMemoryTool},signal),signal);
      try {
        const turn=await request();
        if(turn.kind!=='final'||!options.organizeFiles||!options.enableSafeWorkspaceActionTool)return turn;
        const legacyOrganization=turn.response.workbenchActions?.some(action=>action.operation==='file.createFolder'||action.operation==='file.move'||action.operation==='file.rename');
        const priorOrganization=history.filter(message=>message.role==='assistant'&&message.tool_calls?.some(call=>call.function.name==='organize_files'));
        const folderOnly=movingFiles&&priorOrganization.length===1&&JSON.stringify(priorOrganization[0]).includes('create_folder');
        if(!legacyOrganization&&(!folderOnly||checkedFolderOnlyCompletion))return turn;
        if(folderOnly)checkedFolderOnlyCompletion=true;
        const corrected=await request([options.modeInstructions,'Use organize_files tool calls for folder creation, file moves, and filename replacements. Continue the original request from the actual tool results. If the destination was created, check it and move the requested files that remain. For rename requests, use the exact file paths and replacement text from the current folder listing, preserve extensions, and wait for the tool result. If blocked, explain what remains in your final reply.'].filter(Boolean).join('\n'));
        if(corrected.kind==='final'&&corrected.response.workbenchActions?.some(action=>action.operation==='file.createFolder'||action.operation==='file.move'||action.operation==='file.rename')){
          throw new Error('The model returned a file operation outside the tool loop. The returned operation was not applied.');
        }
        return corrected;
      } catch (error) {
        signal?.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        if (/reply didn.t match the format|couldn.t read the reply as JSON/i.test(message)) {
          const correction = 'Your previous reply could not be parsed and no operation from that reply ran. Retry this step using the current request and context. Return one valid JSON response with intent, reply, layout and actions. For a requested file creation, use intent workspace_action and one workbenchActions object with operation file.createText, widgetId, path relative to the connected folder, and text (an empty string for a blank file). Set layout and actions to empty arrays. Do not use Markdown fences.';
          return await request([options.modeInstructions, correction].filter(Boolean).join('\n'));
        }
        if (options.provider !== 'deepseek' || !/empty reply|incomplete reply|reply didn.t match the format|couldn’t read the reply as JSON|invalid (?:Still )?tool call|unsupported tool-call turn|without using the confirmation tool/i.test(message)) throw error;
        if (message.includes('without using the confirmation tool')) {
          const correction = 'Retry the current step. The previous response put an operation in text, and no action was executed for that response. For a supported pending change, send one real propose_workspace_action tool call with the latest revision. If the revision is missing, call inspect_workspace first. If the action is unsupported or the target is ambiguous, explain or ask in plain text. Do not print a JSON proposal.';
          return await request([options.modeInstructions, correction].filter(Boolean).join('\n'));
        }
        if (/empty reply/i.test(message)) {
          const correction='Your previous response contained only whitespace. Continue the current request with a valid tool call or a concise JSON response. Do not send an empty or whitespace-only reply.';
          return await request([options.modeInstructions, correction].filter(Boolean).join('\n'));
        }
        return await request();
      }
    },
    executeTool:(call:AgentToolCall)=>dispatcher(call),appendToolRound,
    ...(options.toolRegistry?{confirmationRequiredToolNames:[...(enableNotesOnlyTool?['add_widget']:[]),...(options.enableSafeWorkspaceActionTool?['propose_workspace_action']:[]),...(options.enableAssistantMemoryTool?['propose_assistant_memory']:[])]}:{}),
  };
  const wrapResult=async(result:AgentLoopResult<ProviderAgentMessage,AssistantReply>,allowSnapshotCheck=true,activeSignal=options.signal):Promise<ProviderAgentOutcome>=>{
    if(result.status==='awaiting_confirmation'){
      if(!options.toolRegistry||result.proposal===null||typeof result.proposal!=='object'||!['add_widget','workspace_action','assistant_memory'].includes(String((result.proposal as {kind?:unknown}).kind)))throw new Error('formā received an unsupported agent proposal. Nothing was changed.');
      const proposal=result.proposal as ProviderAgentProposal;
      const continueWith=(execution:AgentToolExecution)=>async(signal?:AbortSignal)=>wrapResult(await resumeAgentLoop({...loopOptions,signal},result.continuation,execution),false,signal);
      const execute=async()=>proposal.kind==='add_widget'?options.toolRegistry!.executeConfirmed(proposal):proposal.kind==='workspace_action'?options.toolRegistry!.executeConfirmedAction(proposal):options.toolRegistry!.executeConfirmedMemory(proposal);
      const markUsed=()=>{if(proposal.kind==='assistant_memory')memoryToolUsed=true};
      if(options.autoApply?.(proposal)){
        activeSignal?.throwIfAborted();
        markUsed();
        const execution=await execute();
        options.onApplied?.(execution,proposal);
        return continueWith(execution)(activeSignal);
      }
      return {status:'awaiting_confirmation',proposal,approve:async()=>{markUsed();const execution=proposal.kind==='add_widget'?await options.toolRegistry!.executeConfirmed(proposal):proposal.kind==='workspace_action'?await options.toolRegistry!.executeConfirmedAction(proposal):await options.toolRegistry!.executeConfirmedMemory(proposal);return {execution,resume:continueWith(execution)}},decline:async(signal?:AbortSignal)=>{markUsed();return wrapResult(await resumeAgentLoop({...loopOptions,signal},result.continuation,{status:'failed',mutation:'none',error:'The user declined this proposal. Nothing was changed.'}),false)}};
    }
    if(result.status==='cancelled')throw new DOMException('Response stopped.','AbortError');
    if(result.status!=='final')throw new Error(`The agent stopped before a final answer (${result.status.replace('_',' ')}).`);
    const inspectionFailure=result.toolResults.find(item=>item.toolName==='inspect_workspace'&&item.execution.status==='failed');
    if(inspectionFailure?.execution.status==='failed')throw new Error(`formā could not inspect the workspace. ${inspectionFailure.execution.error}`);
    const gatedActionFailure=result.toolResults.find((item,index)=>{
      if(!['add_widget','propose_workspace_action','propose_assistant_memory'].includes(item.toolName)||item.execution.status!=='failed')return false;
      if(item.execution.error==='The user declined this proposal. Nothing was changed.')return false;
      const recovered=item.execution.mutation==='none'&&item.execution.error.startsWith('Workspace state changed.')
        && result.toolResults.slice(index+1).some(next=>next.toolName===item.toolName&&next.execution.status==='succeeded');
      return !recovered;
    });
    if(gatedActionFailure?.execution.status==='failed')throw new Error(`formā could not complete the reviewed workspace action. ${gatedActionFailure.execution.error}`);
    if(allowSnapshotCheck)options.validateWorkspace?.();
    return {
      status:'final',
      response:result.response,
      ...(result.response.intent==='clarification'&&result.response.reply.trim()?{
        answerClarification:async(answer:string,signal?:AbortSignal)=>{
          currentImage=undefined;
          const history:ProviderAgentMessage[]=[...result.history,
            {role:'assistant',content:result.response.reply},
            {role:'user',content:answer}];
          return wrapResult(await runAgentLoop({...loopOptions,history,signal}),false,signal);
        },
      }:{}),
    };
  };
  return wrapResult(await runAgentLoop(loopOptions));
}
export async function widgetImage(id:string):Promise<string> {
  const node=document.getElementById('widget-'+id);
  if(!node||node.closest('[hidden]'))throw new Error('This widget is no longer visible.');
  const viewport=node.closest('.canvas-viewport')?.getBoundingClientRect(),bounds=node.getBoundingClientRect();
  if(!viewport||bounds.left<viewport.left||bounds.top<viewport.top||bounds.right>viewport.right||bounds.bottom>viewport.bottom)throw new Error('Bring the whole widget into the visible canvas before sharing a screenshot.');
  return imageData(await captureWidget(node,false));
}
/** Capture only the active workspace viewport (canvas or fixed page), excluding the assistant and detached desktop windows. */
export async function workspaceImage():Promise<string> {
  const canvas=[...document.querySelectorAll<HTMLElement>('.canvas-viewport')].find(item=>!item.closest('[hidden]'));
  const page=[...document.querySelectorAll<HTMLElement>('.workspace-surface:not([hidden]) :is(.dashboard-home,.library-home)')].find(item=>!item.closest('[hidden]'));
  // Fixed pages may be taller than the window: capture their scroll viewport, not the full document.
  const node=canvas??page?.closest<HTMLElement>('.main > .content');
  if(!node)throw new Error('The active workspace is not visible.');
  const bounds=node.getBoundingClientRect();
  if(bounds.width<1||bounds.height<1)throw new Error('The workspace is not ready to capture.');
  return imageData(await captureWidget(node,false,true,false));
}
async function imageData(blob:Blob):Promise<string>{
  const image=await createImageBitmap(blob);
  try{
    const scale=Math.min(1,ASSISTANT_IMAGE_MAX_DIMENSION/image.width,ASSISTANT_IMAGE_MAX_DIMENSION/image.height),canvas=document.createElement('canvas');
    let width=Math.max(1,Math.round(image.width*scale)),height=Math.max(1,Math.round(image.height*scale));
    const context=canvas.getContext('2d');if(!context)throw new Error('Could not prepare the widget screenshot.');
    for(let attempt=0;attempt<8;attempt++){
      canvas.width=width;canvas.height=height;context.drawImage(image,0,0,width,height);
      for(const quality of [ASSISTANT_IMAGE_JPEG_QUALITY,0.88,0.84,0.8]){
        const base64=canvas.toDataURL('image/jpeg',quality).split(',')[1];
        if(base64.length<=ASSISTANT_IMAGE_MAX_BASE64_LENGTH)return base64;
      }
      if(Math.max(width,height)<=1280)break;
      width=Math.max(1,Math.round(width*0.85));height=Math.max(1,Math.round(height*0.85));
    }
    throw new Error('This screenshot is too large to share.');
  }finally{image.close();}
}
