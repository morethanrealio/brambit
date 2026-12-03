// Working memory of an app task, sized on the context window of the model that runs it.
//
// The task keeps what the model read in its prompt up to contextChars; past that the
// oldest results it already saw are collapsed into references, one per step
// (coding-context.mjs). A collapse rewrites the start of the prompt, so the provider's
// prefix cache misses from that point on, on every step, and the code still readable
// shrinks until a summary replaces the history. With one fixed size for every model the
// builder spent most of a long task in that state: on the production jobs of 2026-12 a
// call at the bound cost three times one below it.
//
// So a model with a declared window gets a working memory in proportion to it, and
// the summary (compactChars) comes BEFORE the collapse bound: between two summaries the
// prompt only grows at its end, which is what the prefix cache needs. The collapse stays
// as the net for a summary that fails. A provider with no declared window keeps the
// sizes the builder always had.
import {TOGETHER_FLASH_MODELS} from '../core-proto/providers/together-flash-contract.mjs';
import {DEEPSEEK_API_MODEL} from '../core-proto/deepseek/provider.mjs';
import {FILE_PAGE_CHARS} from '../core-proto/file-page.mjs';
import {DEFAULT_CODING_CONTEXT_CHARS,MAX_CODING_CONTEXT_CHARS} from './coding-context.mjs';

// Context window, in tokens, by provider name (`<provider>:<model>`, the name the provider
// factories give). Together: its /v1/models listing, read on 2026-12-02. DeepSeek API: the
// catalog of DeepSeek's own harness for the same model. Add a route here only with the
// window its provider declares; a guess that is too large fails every call past it.
const WINDOW_TOKENS=new Map([
  ...[...TOGETHER_FLASH_MODELS].map(model=>[`together:${model}`,1_048_576]),
  [`deepseek:${DEEPSEEK_API_MODEL}`,1_048_576],
]);
// A fallback chain (`a->fallback:b`) may answer with any of its links, so it has the
// window of the smallest one, and none when one link is unknown.
export function declaredWindow(providerName){
  if(typeof providerName!=='string'||!providerName)return null;
  let window=Infinity;
  for(const link of providerName.split('->fallback:')){
    const tokens=WINDOW_TOKENS.get(link);if(!tokens)return null;
    window=Math.min(window,tokens);
  }
  return window;
}
// The prompt also carries the system text, the tool definitions and the answer, and
// chars/3 only estimates tokens: the history takes at most this share of the window.
const WINDOW_SHARE=.4;
// A page must fit the 20,000 characters a file page may take once escaped (file-page.mjs).
const MAX_PAGE_CHARS=16000;
const DEFAULT_WORKING_SET=Object.freeze({contextChars:DEFAULT_CODING_CONTEXT_CHARS,compactChars:DEFAULT_CODING_CONTEXT_CHARS,tailChars:36000,pageChars:FILE_PAGE_CHARS});
// contextChars: collapse bound. compactChars: history size that asks for a summary.
// tailChars: recent messages a summary keeps as they are. pageChars: file page.
export function appWorkingSet(providerName){
  const window=declaredWindow(providerName);
  const contextChars=window?Math.min(MAX_CODING_CONTEXT_CHARS,Math.floor(window*WINDOW_SHARE)*3):0;
  if(contextChars<=DEFAULT_CODING_CONTEXT_CHARS)return DEFAULT_WORKING_SET;
  const compactChars=Math.floor(contextChars*.8);
  return Object.freeze({contextChars,compactChars,tailChars:Math.floor(compactChars/4),
    pageChars:Math.max(FILE_PAGE_CHARS,Math.min(MAX_PAGE_CHARS,Math.floor(contextChars/24)))});
}
