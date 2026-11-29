import type { ChatMessage } from './provider.js';

export const postToolHookContextPrefix = 'Post-tool hook context:\n';
export const stopHookContextPrefix = 'Stop hook feedback:\n';

export function isPostToolHookContext(message: ChatMessage): boolean {
  return message.role === 'user' && message.origin === 'harness' &&
    message.content.startsWith(postToolHookContextPrefix);
}

export function isStopHookContext(message: ChatMessage): boolean {
  return message.role === 'user' && message.origin === 'harness' &&
    message.content.startsWith(stopHookContextPrefix);
}

export function toolHookNotes(outcome: unknown): string[] {
  if (!outcome || typeof outcome !== 'object' || !('additionalContext' in outcome) ||
      !Array.isArray(outcome.additionalContext)) return [];
  return outcome.additionalContext.slice(0,4)
    .flatMap(note => typeof note === 'string' && note.trim() ? [note.trim().slice(0,2048)] : []);
}

/** The same bounded presentation is used live and when replaying explicit text. */
export function modelToolText(value:unknown,modelText?:string):string {
  const text=modelText??JSON.stringify(value)??'null';
  if(Buffer.byteLength(text,'utf8')<=128*1024)return text;
  return JSON.stringify({truncated:true,originalBytes:Buffer.byteLength(text,'utf8'),preview:text.slice(0,16000),hint:'Tool result exceeded 128 KiB. Query a smaller page/range; this preview is not a complete edit source.'});
}

const batchLimit=200_000;
const omission='Tool output omitted to fit the batch budget. Request a smaller page or range if available.';

/** Keep all result slots and shorten only the largest presentations needed to fit. */
export function projectToolBatchText(contents:readonly string[]):{index:number;content:string}[] {
  const sizes=contents.map((content,index)=>({index,bytes:Buffer.byteLength(content,'utf8')}));
  let total=sizes.reduce((sum,item)=>sum+item.bytes,0);
  if(total<=batchLimit)return [];

  // Even a marker per result may not fit with an exceptionally large number of calls.
  const fallback=contents.length*Buffer.byteLength(omission)<=batchLimit?omission:'';
  const fallbackBytes=Buffer.byteLength(fallback);
  const replacements=[];
  for(const {index,bytes} of sizes.sort((a,b)=>b.bytes-a.bytes)){
    if(total<=batchLimit)break;
    if(bytes<=fallbackBytes)continue;
    const preview=JSON.stringify({
      truncated:true, originalBytes:bytes, preview:contents[index].slice(0,512),
      hint:'Tool batch output limit reached. This preview is incomplete. Query a smaller page or range if available.',
    });
    const previewBytes=Buffer.byteLength(preview,'utf8');
    const content=previewBytes<bytes&&total-bytes+previewBytes<=batchLimit?preview:fallback;
    total+=Buffer.byteLength(content,'utf8')-bytes;
    replacements.push({index,content});
  }
  return replacements;
}
