// Task list of an app task in edit mode: the steps of the objective, written by the model
// that runs the task and kept in the task record.
//
// When the context is summarized the code the model read leaves it, and a round that
// resumes starts from the checkpoint. Without a list the model can only find what is
// left by reading the app again, which an app larger than its working memory never
// finishes doing. The list is what it gets back at those two moments (the head of a
// summary and the message that resumes a task), so it can take the next open step and
// read only what that step needs.
//
// The list is a plan, never evidence: writing it changes nothing in the app, so it is not
// progress for the bounds of the automatic requeue nor for the read streak
// (app-task-runner.mjs), and a step marked completed proves nothing to the summarizer.
export const APP_TASK_LIST_TOOL='update_task_list';
const STATUSES=['pending','in_progress','completed'];
const MAX_STEPS=40,MAX_STEP_CHARS=200;
export const APP_TASK_LIST_GUIDANCE=`When the objective takes several changes, record its steps with ${APP_TASK_LIST_TOOL} before the first one and keep the list current. It is given back to you after a context summary and when the task resumes, so you can go on from the next open step without reading the app again.`;
const line=s=>String(s).replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,MAX_STEP_CHARS);
const valid=x=>!!x&&typeof x==='object'&&typeof x.content==='string'&&STATUSES.includes(x.status);
// What a saved record holds, read defensively: a record is data, not trusted shape.
const saved=list=>(Array.isArray(list)?list:[]).filter(valid).slice(0,MAX_STEPS);
export function appTaskListLines(list) {
  return saved(list).map((x,i)=>`${i+1}. [${x.status}] ${line(x.content)}`);
}
// The block the model gets back. Empty with no list, so a task without one reads as before.
export function appTaskListBlock(list,when='now') {
  const lines=appTaskListLines(list);
  if(!lines.length)return '';
  return `Your task list ${when}, kept by the system (${APP_TASK_LIST_TOOL} replaces it):\n${lines.join('\n')}\nGo on from the first step that is not completed and read only what it needs. When every step is completed, validate and finish.`;
}
export function makeAppTaskListTool({task,persist}) {
  return {name:APP_TASK_LIST_TOOL,
    description:`Records the COMPLETE list of steps of this task, replacing the previous list. One short line per concrete step, at most ${MAX_STEPS} steps of up to ${MAX_STEP_CHARS} characters. Keep one step in_progress and mark a step completed only after its change was applied to the app. Skip it for a single change. It records your plan only: it changes nothing in the app and is not proof that a step was done.`,
    parameters:{type:'object',required:['steps'],properties:{steps:{type:'array',maxItems:MAX_STEPS,description:'Every step of the task, in order, the finished ones included.',
      items:{type:'object',required:['content','status'],properties:{content:{type:'string',description:'What the step is, as a short imperative line.'},status:{type:'string',enum:STATUSES}}}}}},
    async run(args) {
      const steps=args?.steps;
      if(!Array.isArray(steps))return {ok:false,error:'steps must be the complete list of steps.'};
      if(steps.length>MAX_STEPS)return {ok:false,error:`At most ${MAX_STEPS} steps; group the smaller ones.`};
      const bad=steps.findIndex(x=>!valid(x)||!line(x.content));
      if(bad>=0)return {ok:false,error:`steps[${bad}] needs a non-empty content and a status among ${STATUSES.join(', ')}.`};
      const previous=task.taskList;
      task.taskList=steps.map(x=>({content:line(x.content),status:x.status}));
      try{await persist();}catch(e){task.taskList=previous;throw e;}
      // Counts only. A tool result is material for the links the job may show the person
      // (coding-runtime.mjs), and these lines are text the model wrote.
      const count=status=>task.taskList.filter(x=>x.status===status).length;
      return {ok:true,pending:count('pending'),in_progress:count('in_progress'),completed:count('completed')};
    }};
}
