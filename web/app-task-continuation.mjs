// User message of a round that resumes a task already under way (automatic requeue or the
// person asking to continue). The objective stays in the system prompt; sending it again as
// a user message made the model treat each round as a brand new request and start over.
// What the model gets instead is the state of the app as the host sees it now, and the
// task list it keeps, when it has one.
import { appTaskListBlock } from './app-task-list.mjs';
const clean=s=>String(s).replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,200);
export function appFileLines(files,written) {
  const own=new Set(written||[]);
  const listed=(Array.isArray(files)?files:[]).filter(f=>typeof f?.caminho==='string');
  const lines=listed.slice(0,80).map(f=>`- ${clean(f.caminho)}${Number.isSafeInteger(f.bytes)?` (${f.bytes} bytes)`:''}${own.has(f.caminho)?' [saved by this task]':''}`);
  if(listed.length>lines.length)lines.push(`- and ${listed.length-lines.length} more`);
  return lines;
}
export function appTaskContinuation({mode,files=[],written=[],taskList}={}) {
  const lines=appFileLines(files,written),list=appTaskListBlock(taskList,'right now');
  return [
    'Continue the same task from where it stopped. This is not a new request: the objective is unchanged and is in your instructions.',
    lines.length?`Files in the app right now, listed by the system:\n${lines.join('\n')}\nTrust this list and the current files over your memory of earlier steps.`:'The app has no files yet.',
    ...(list?[list]:[]),
    mode==='edicao'
      ?'Do not start over and do not rewrite a file that is already saved. Check what the objective still lacks, read only what the next change needs, make that change, and validate at the end.'
      :'Do not start over. Go on from the evidence already recorded and cover what is still missing.',
  ].join('\n\n');
}
