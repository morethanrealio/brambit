import {buildQuestions} from './build-feedback.mjs';
// Presentation only. This flag NEVER grants execution, publication or access.
export function wantsTechnicalAppDetails(request='') {
  const s=String(request).slice(0,16000).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  if(/\b(?:sem|nao|without|no|sin|do not|don't)\s+(?:(?:quero|preciso|precisa|mostre|inclua|want|need|show|include|quiero|necesito|muestres|incluyas|os|the|any)\s+){0,3}(?:detalhes|details|detalles|tecnic|technical|diagnostic|arquivos|files)\w*/.test(s))return false;
  return /\b(?:detalhes tecnicos|relatorio tecnico|diagnosticos|technical details|technical report|diagnostics|detalles tecnicos|informe tecnico|quais arquivos|which files|que archivos)\b/.test(s);
}
const copy={
  pt:{bootUp:'Testei ligar o app aqui e ele ligou normalmente.',bootDown:'Testei ligar o app aqui e ele não ligou: essa versão ainda não funciona e não foi publicada.',retry:'Quer que eu tente consertar?',savedFor:'Salvei as alterações para:',live:'A versão no ar ainda não tem essa mudança. Posso publicar pra você testar?',saved:'As alterações desta etapa estão salvas.',unchanged:'Terminei a verificação desta etapa, sem alterar arquivos.',unpublished:'Ainda não publiquei essa versão.',offer:'Quer publicar essa versão ou ajustar mais alguma coisa?',pending:'A publicação está aguardando sua confirmação. Posso publicar?',publishFailed:'A publicação foi bloqueada e não foi concluída. Precisamos resolver o impedimento antes de tentar novamente.',partial:'O que já foi salvo está preservado.',stopped:'Não consegui concluir esta etapa.',validation:'Ainda falta concluir as verificações desta etapa.',failed:'As verificações ainda apontam problemas que precisam ser corrigidos.',paused:'Pausei antes de terminar. Quer que eu continue?',loop:'Parei porque as últimas consultas ao código não trouxeram nada novo.',uncertain:'Preciso conferir se a última alteração foi salva antes de continuar, para não repeti-la.',access:'Não consegui confirmar seu acesso a esse app. Preciso resolver isso antes de continuar.',changed:'O app mudou durante o trabalho. Preciso conferir a versão atual antes de continuar.',scope:'O pedido mudou em relação ao que estava autorizado. Posso preparar a mudança de escopo para você confirmar?',credit:'Seu saldo de créditos acabou. Podemos continuar quando houver saldo disponível.',reserved:'Parte dos seus créditos está comprometida com outras solicitações. Preciso aguardar a confirmação desse consumo antes de continuar.',insufficient:'O saldo disponível não cobre a próxima solicitação. O trabalho que já foi salvo está preservado.',accounting:'Preciso conferir o consumo de uma solicitação anterior antes de continuar, para não repetir a cobrança.',service:'Não consegui continuar por uma falha no serviço. O trabalho que já foi salvo está preservado.',creditService:'Não consegui conferir os créditos disponíveis agora. Não vou tratar isso como falta de saldo.',limit:'O limite de apps do seu plano foi atingido, então não dá pra criar este app.',limitNothing:'Não criei nem alterei nenhum arquivo.'},
  en:{bootUp:'I test-started the app here and it came up normally.',bootDown:'I test-started the app here and it did not come up: this version does not work yet and was not published.',retry:'Would you like me to try to fix it?',savedFor:'I saved the changes for:',live:'The live version does not have this change yet. May I publish it so you can test?',saved:'The changes from this stage are saved.',unchanged:'I finished checking this stage without changing any files.',unpublished:'I have not published this version yet.',offer:'Would you like to publish this version or make more changes?',pending:'Publication is awaiting your confirmation. May I publish?',publishFailed:'Publication was blocked and did not complete. We need to resolve the issue before trying again.',partial:'Previously saved work is preserved.',stopped:'I could not finish this stage.',validation:'The checks for this stage still need to finish.',failed:'The checks still found issues that need fixing.',paused:'I paused before finishing. Would you like me to continue?',loop:'I stopped because the last queries to the code brought nothing new.',uncertain:'I need to check whether the last change was saved before continuing, so I do not repeat it.',access:'I could not confirm your access to this app. That needs resolving before I continue.',changed:'The app changed during the work. I need to check the current version before continuing.',scope:'The request differs from what was authorized. May I prepare a scope change for you to confirm?',credit:'Your credit balance has run out. We can continue when credit is available.',reserved:'Some credits are committed to other requests. I need confirmation of that usage before continuing.',insufficient:'The available balance does not cover the next request. Previously saved work is preserved.',accounting:'I need to check usage from a previous request before continuing, to avoid charging twice.',service:'A service failure prevented me from continuing. Previously saved work is preserved.',creditService:'I could not check the available credits just now. I will not treat that as an exhausted balance.',limit:'Your plan\'s app limit has been reached, so this app cannot be created.',limitNothing:'I did not create or change any files.'},
  es:{bootUp:'Probé encender la app aquí y arrancó con normalidad.',bootDown:'Probé encender la app aquí y no arrancó: esta versión todavía no funciona y no fue publicada.',retry:'¿Quieres que intente arreglarla?',savedFor:'Guardé los cambios para:',live:'La versión publicada todavía no tiene este cambio. ¿La publico para que la pruebes?',saved:'Los cambios de esta etapa están guardados.',unchanged:'Terminé de revisar esta etapa sin modificar archivos.',unpublished:'Todavía no publiqué esta versión.',offer:'¿Quieres publicar esta versión o hacer más cambios?',pending:'La publicación espera tu confirmación. ¿Puedo publicar?',publishFailed:'La publicación fue bloqueada y no se completó. Necesitamos resolver el impedimento antes de intentarlo de nuevo.',partial:'El trabajo guardado se conserva.',stopped:'No pude terminar esta etapa.',validation:'Falta terminar las verificaciones de esta etapa.',failed:'Las verificaciones todavía encontraron problemas que necesitan corrección.',paused:'Pausé antes de terminar. ¿Quieres que continúe?',loop:'Me detuve porque las últimas consultas al código no aportaron nada nuevo.',uncertain:'Necesito comprobar si se guardó el último cambio antes de continuar, para no repetirlo.',access:'No pude confirmar tu acceso a esta app. Necesito resolverlo antes de continuar.',changed:'La app cambió durante el trabajo. Necesito revisar la versión actual antes de continuar.',scope:'El pedido cambió respecto a lo autorizado. ¿Puedo preparar el cambio de alcance para que lo confirmes?',credit:'Se agotó tu saldo de créditos. Podemos continuar cuando haya saldo disponible.',reserved:'Parte de tus créditos está comprometida con otras solicitudes. Necesito confirmar ese consumo antes de continuar.',insufficient:'El saldo disponible no cubre la próxima solicitud. El trabajo guardado se conserva.',accounting:'Necesito verificar el consumo de una solicitud anterior antes de continuar, para no cobrar dos veces.',service:'Una falla del servicio me impidió continuar. El trabajo guardado se conserva.',creditService:'No pude consultar los créditos disponibles ahora. No lo trataré como falta de saldo.',limit:'Se alcanzó el límite de apps de tu plan, así que no se puede crear esta app.',limitNothing:'No creé ni modifiqué ningún archivo.'}
};
// First sentence of the goal, with no control/markup, up to 180 characters.
export function goalLine(objetivo='') {
  const s=String(objetivo||'').replace(/[\u0000-\u001f\u007f<>`*_]/g,' ').replace(/\s+/g,' ').trim();
  if(!s)return '';
  const first=(s.match(/^.+?[.!?](?=\s|$)/)||[s])[0].replace(/[.!?]+$/,'');
  const low=first.charAt(0).toLowerCase()+first.slice(1);
  return (low.length>180?low.slice(0,177).replace(/\s+\S*$/,'')+'…':low)+'.';
}
// The app cap refusal in the words of the permissions port (trusted, never the
// model), or the generic line when the port gave none.
export function appLimitLine(build,language='pt-BR') {
  const lang=/^en\b/i.test(language)?'en':/^es\b/i.test(language)?'es':'pt';
  const own=String(build?.limite?.mensagem||'').replace(/[\u0000-\u001f\u007f<>`]/g,' ').replace(/\s+/g,' ').trim().slice(0,400);
  return own||copy[lang].limit;
}
// Only trusted execution states select the response. No free-form model claims,
// file paths, diagnostic payloads, code or extra model call enter the default reply.
export function appEditingReply(build,language='pt-BR',{publication=null,publicationError=''}={}) {
  const lang=/^en\b/i.test(language)?'en':/^es\b/i.test(language)?'es':'pt',w=copy[lang];
  const saved=Array.isArray(build.arquivos)&&build.arquivos.some(x=>typeof x==='string'&&x.length>0);
  const ready=build.estado==='consistencia_validada'&&build.motivo==='completed'&&build.validacao==='aprovado'&&/^[a-f0-9]{64}$/.test(build.revisao||'')&&build.background!==true;
  const questions=buildQuestions(Array.isArray(build.perguntas)?build.perguntas.join('\n'):'').join(' ');
  // publicationError = the REAL reason for the block, written by the tool
  // that blocked it. Without it the owner read "foi bloqueada" without ever
  // knowing what to fix.
  if(publication==='failed')return [saved?w.saved:'',String(publicationError||'').trim()||w.publishFailed].filter(Boolean).join(' ');
  if(publication==='pending')return [saved?w.saved:'',w.pending].filter(Boolean).join(' ');
  // Over the plan cap nothing was written and nothing waits to resume.
  if(build.motivo==='app_limit'&&!saved)return [appLimitLine(build,language),w.limitNothing].join(' ');
  // The owner needs to know WHAT changed to decide whether to publish (case
  // of 2026-09-25: got "alterações salvas, quer publicar?" without knowing it was
  // the fix for the stuck screen, and stopped). Comes from the task's goal
  // (the authorized request), not from the model's report.
  const goal=goalLine(build.objetivo);
  // What the host saw when it started this validated draft (the proof of life),
  // never what the model said about it. An app that did not come up is not
  // offered for publication: the person reads that it did not start and decides
  // whether to try a fix. A proof that did not run, or an app that started with
  // something of its own not answering, leaves the reply as it was.
  const proof=build.prova_de_vida?.ok===true?build.prova_de_vida.veredito:null;
  const what=saved&&goal?`${w.savedFor} ${goal}`:saved?w.saved:w.unchanged;
  if(ready&&['crashou','nao_subiu'].includes(proof))return [what,w.bootDown,questions||w.retry].join(' ');
  const up=proof==='passou'?[w.bootUp]:[];
  if(ready&&saved&&goal)return [what,...up,questions||w.live].join(' ');
  if(ready)return [what,...up,w.unpublished,questions||w.offer].join(' ');
  const reasons={execution_window:w.paused,requeue_limit:w.paused,new_user_input:w.stopped,task_budget:w.stopped,read_coverage_loop:w.loop,no_progress:w.loop,repeated_calls:w.loop,duplicate_mutation:w.uncertain,uncertain_action:w.uncertain,access_denied:w.access,target_changed:w.access,draft_changed:w.changed,mode_conflict:w.scope,scope_clarification:w.scope,account_credit_exhausted:w.credit,account_credit_reserved:w.reserved,credit_reservation_unavailable:w.insufficient,credit_reconciliation_required:w.accounting,credit_control_unavailable:w.creditService,credit_quote_unavailable:w.creditService,provider_failure:w.service,provider_unavailable:w.service};
  const reason=reasons[build.motivo]||(build.validacao==='reprovado'?w.failed:build.motivo==='edit_validation_pending'||build.estado==='nao_validado'?w.validation:w.stopped);
  return [reason,saved?w.saved:'',w.unpublished,questions].filter(Boolean).join(' ');
}
