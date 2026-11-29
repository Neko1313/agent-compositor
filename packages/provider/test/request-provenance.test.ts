import {expect,it} from 'vitest';
import {NativeProvider,OpenAICompatProvider} from '../src/index.js';
it.each(['openai-compat','openai-responses','anthropic','gemini'] as const)('keeps host userRequest metadata off the %s wire',async type=>{
 let body='';
 const fetch:typeof globalThis.fetch=async(_url,init)=>{
  body=String(init?.body);
  const event=type==='anthropic'?{type:'message_stop'}:type==='gemini'?{candidates:[{content:{parts:[{text:'ok'}]},finishReason:'STOP'}]}:type==='openai-responses'?{type:'response.completed',response:{status:'completed'}}:{choices:[{delta:{content:'ok'},finish_reason:'stop'}]};
  return new Response(`data: ${JSON.stringify(event)}\n\n`,{headers:{'content-type':'text/event-stream'}});
 };
 const config={apiKey:'',model:'fixture',baseUrl:'http://provider.invalid/v1',fetch,retries:0};
 const provider=type==='openai-compat'?new OpenAICompatProvider(config):new NativeProvider({...config,type});
 for await(const _event of provider.complete({signal:new AbortController().signal,tools:[],messages:[{role:'user',content:'PREPARED_CONTEXT',userRequest:'HOST_ONLY_ORIGINAL_REQUEST'}]})){}
 expect(body).toContain('PREPARED_CONTEXT');expect(body).not.toContain('HOST_ONLY_ORIGINAL_REQUEST');expect(body).not.toContain('userRequest');
});

it.each(['openai-compat','openai-responses','anthropic','gemini'] as const)('keeps image tool results correlated on the %s wire', async type => {
 let body: any;
 const fetch: typeof globalThis.fetch = async (_url, init) => {
  body = JSON.parse(String(init?.body));
  const event = type === 'anthropic' ? {type:'message_stop'} : type === 'gemini' ? {candidates:[{finishReason:'STOP'}]}
    : type === 'openai-responses' ? {type:'response.completed',response:{status:'completed'}} : {choices:[{delta:{content:'ok'},finish_reason:'stop'}]};
  return new Response(`data: ${JSON.stringify(event)}\n\n`, {headers:{'content-type':'text/event-stream'}});
 };
 const config = {apiKey:'',model:'fixture',baseUrl:'http://provider.invalid/v1',fetch,retries:0};
 const provider = type === 'openai-compat' ? new OpenAICompatProvider(config) : new NativeProvider({...config,type});
 for await (const _event of provider.complete({signal:new AbortController().signal,tools:[],messages:[
  {role:'user',content:'Inspect the plot'},
  {role:'assistant',content:'',toolCalls:[{id:'plot',name:'read',args:{}}]},
  {role:'tool',name:'read',toolCallId:'plot',content:'Saved plot',images:[{mimeType:'image/png',data:'fixture-image'}]},
 ]})) {}
 switch (type) {
  case 'anthropic':
   expect(body.messages[2].content[0]).toEqual({type:'tool_result',tool_use_id:'plot',content:[
    {type:'text',text:'Saved plot'},{type:'image',source:{type:'base64',media_type:'image/png',data:'fixture-image'}},
   ]});
   break;
  case 'openai-responses':
   expect(body.input.at(-1)).toEqual({type:'function_call_output',call_id:'plot',output:[
    {type:'input_text',text:'Saved plot'},{type:'input_image',image_url:'data:image/png;base64,fixture-image'},
   ]});
   break;
  case 'openai-compat':
   expect(body.messages.at(-1)).toMatchObject({role:'tool',tool_call_id:'plot',content:expect.stringContaining('text description only')});
   expect(JSON.stringify(body)).not.toContain('fixture-image');
   break;
  case 'gemini':
   expect(body.contents.at(-1).parts[0].functionResponse).toMatchObject({id:'plot', response:{result:expect.stringContaining('text description only')}});
   expect(JSON.stringify(body)).not.toContain('fixture-image');
 }
});
