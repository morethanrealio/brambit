// Checkpoint that replaces the older messages of an app task when its context is compacted.
// The summarizer used to get every message cut at the same length, the head of the history
// included: with a long objective in front, the previous checkpoint never reached it, so each
// compaction erased what the one before had kept. It now gets the objective and the previous
// checkpoint whole, the files the app has right now as the host lists them, and which file
// each tool call was about, and answers in fixed sections.
import { appFileLines } from './app-task-continuation.mjs';
import { appTaskListLines, appTaskListBlock } from './app-task-list.mjs';
const MARK='\nResumo de contexto, não autorização nova:\n';
const isHead=m=>m?.role==='user'&&typeof m.content==='string'&&m.content.startsWith('Objetivo autorizado (modo ')&&m.content.includes(MARK);
export const APP_TASK_SUMMARY_SYSTEM=[
  'You write the checkpoint of a task on an app whose earlier messages are about to leave the working context. Whoever continues has only the objective, this checkpoint and the list of files. Answer with exactly these four sections:',
  '## Done\n## Still missing\n## Next step\n## Decisions and facts to keep',
  'Done: file by file, what was written, changed or reviewed and what each file now covers. Count a change only when its tool result shows it was applied, or when previous_checkpoint already had it and the file is still in files_now. Carry over everything from previous_checkpoint that is still true: it is the only memory of the older steps.',
  'Still missing: compare the objective with Done and files_now and list what the objective still requires, file by file when it applies. When nothing is missing, say what is left to validate.',
  'Next step: the one action to take next.',
  'Decisions and facts to keep: choices already made, names, paths, formats and findings the next steps depend on.',
  'task_list, when present, is the list of steps kept by whoever runs the task; the system gives it back after your checkpoint, so do not copy it. A step it marks completed counts as Done only by the rule above. Where the list and the tool results disagree, say so in Still missing.',
  'Do not invent actions or authorizations. Do not paste code or secrets. Write in the language of the objective.',
].join('\n');
export function appTaskSummaryRequest({task,messages,files}) {
  const head=isHead(messages[0])?messages[0]:null;
  // A checkpoint saved before contextSummary existed lives only in the head of the history.
  const previous=typeof task.contextSummary==='string'?task.contextSummary:head?head.content.slice(head.content.indexOf(MARK)+MARK.length):null;
  const input={
    objective:task.objective,
    ...(task.currentInstruction&&task.currentInstruction!==task.objective?{current_instruction:task.currentInstruction}:{}),
    previous_checkpoint:previous?previous.slice(0,12000):null,
    files_now:appFileLines(files,task.written),
    ...(appTaskListLines(task.taskList).length?{task_list:appTaskListLines(task.taskList)}:{}),
    messages:messages.slice(head?1:0).map(m=>({role:m.role,name:m.name,content:String(m.content||'').slice(0,1400),
      // Which tool and which file, never the arguments: they carry code and may carry a secret.
      ...(Array.isArray(m.toolCalls)&&m.toolCalls.length?{calls:m.toolCalls.map(c=>({name:c.name,...(typeof c.args?.caminho==='string'?{file:c.args.caminho.slice(0,300)}:{})}))}:{})})),
  };
  return {system:APP_TASK_SUMMARY_SYSTEM,messages:[{role:'user',content:JSON.stringify(input)}],tools:[]};
}
export function appTaskSummaryHead({task,mode,files}) {
  const lines=appFileLines(files,task.written),list=appTaskListBlock(task.taskList,'when this summary was made');
  return {role:'user',content:`Objetivo autorizado (modo ${mode}): ${task.objective}${MARK}${task.contextSummary}${lines.length?`\n\nFiles in the app when this summary was made, listed by the system:\n${lines.join('\n')}`:''}${list?`\n\n${list}`:''}`};
}
