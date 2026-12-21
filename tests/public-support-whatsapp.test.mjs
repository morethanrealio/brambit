// Public support on WhatsApp: whoever writes to the number without an account goes to the
// public assistant only when the installation turned it on, gets a neutral reply while it is
// off, and the login message only where there is no public support; the number's connection
// code still works before that; the linked owner never falls into public. Real inbox
// (local PostgreSQL) and the real handler; the public turn is fake. Chopped-up messages
// become a single turn, and rich plugin outputs go out as their own messages. A photo
// goes with the turn only as the answer to the assistant's request. A message to an extra
// number goes to public support whoever sent it, and its reply leaves through that number.
// With a pace from the plugin, the person's message is marked as read with "typing…" only
// when the turn says an answer is coming, and the bubbles after the first one wait, until
// the person writes again.
import test from 'node:test';
import assert from 'node:assert/strict';
import {inboxFixture,uuid} from '../test-support/wa-inbox-fixture.mjs';
import {postgresSkipReason} from '../test-support/local-postgres.mjs';
import {createWaInbox} from '../web/whatsapp-inbox.mjs';
import {encryptSecret,decryptSecret} from '../web/vault.mjs';
import {createWhatsAppHandler,bubblePacer} from '../web/whatsapp.mjs';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<500;i++){if(await fn())return;await wait(10);}throw Error('Expected state did not arrive');}
Object.assign(process.env,{WA_PHONE_NUMBER_ID:'synthetic-phone',WA_TOKEN:'synthetic',WA_DEBOUNCE_MS:'50',WA_TURN_HEARTBEAT_MS:'0',CHANNEL_RESEND_MS:'0,0',WA_PUBLIC_MERGE_MS:'50',WA_PUBLIC_MERGE_MAX_MS:'2000',WA_DELIVERY_WAIT_MS:'0'});
const payload=messages=>({entry:[{changes:[{value:{metadata:{phone_number_id:'synthetic-phone'},messages}}]}]});
const DONO='5511000000001',CLIENTE='5511000000002';
const JPEG=Buffer.from([0xFF,0xD8,0xFF,0xE0,1,2,3,4,5,6,7,8]);
// A one-page PDF (a blue rectangle), as a diploma sent as a file arrives.
const PDF=(()=>{const objs=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >>'];
 const st='0 0 1 rg 10 10 100 50 re f';objs.push(`<< /Length ${st.length} >>\nstream\n${st}\nendstream`);
 let out='%PDF-1.4\n';const off=[];objs.forEach((o,i)=>{off.push(out.length);out+=`${i+1} 0 obj\n${o}\nendobj\n`;});
 const x=out.length;out+=`xref\n0 ${objs.length+1}\n0000000000 65535 f \n`+off.map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size ${objs.length+1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
 return Buffer.from(out,'latin1');})();
let n=0;const msg=(from,text,extra={})=>({id:'publico-'+(++n),from,type:'text',text:{body:text},...extra});

test('WhatsApp: unknown sender goes to public support only when enabled; owner and connection code keep working as before',{timeout:40000,skip:postgresSkipReason()},async t=>{
 const f=await inboxFixture();const handlers=[];t.after(async()=>{for(const h of handlers)await h.stop();await f.close();});

 // reads: the "read + typing…" calls (number, message id); times: when each message left.
 const original=globalThis.fetch;const sent=[],routes=[],reads=[],times=[];t.after(()=>{globalThis.fetch=original;});
 globalThis.fetch=async(url,options)=>{
  assert(String(url).startsWith('https://graph.facebook.com/'),'unexpected network');
  // routes: the number each message left through and the token it was sent with.
  const through=String(url).match(/\/([^/]+)\/messages$/);
  if(through&&options?.body){const b=JSON.parse(options.body);if(b.type==='text')routes.push([through[1],options.headers.authorization,b.to,b.text.body]);}
  // Received media: its address, then its bytes (photo-ok is a JPEG, pdf-ok a PDF, anything else is neither).
  if(String(url).includes('/download/'))return {ok:true,arrayBuffer:async()=>Uint8Array.from(String(url).endsWith('/photo-ok')?JPEG:String(url).endsWith('/pdf-ok')?PDF:Buffer.from('not an image at all')).buffer};
  const media=String(url).match(/\/((?:photo|pdf)-\w+)$/);
  if(media)return {ok:true,json:async()=>({url:'https://graph.facebook.com/download/'+media[1],mime_type:'image/jpeg'})};
  const body=JSON.parse(options?.body||'{}');
  if(body.status==='read'){assert.deepEqual(body.typing_indicator,{type:'text'});reads.push([through[1],body.message_id]);}
  if(body.type)times.push(Date.now());
  if(body.type==='text'){sent.push({to:body.to,text:body.text.body});return {ok:true,json:async()=>({messages:[{id:'out-'+sent.length}]})};}
  if(body.template?.name==='recusado')return {ok:false,status:400,json:async()=>({error:{message:'(#132000) recusado'}})};
  if(['image','interactive','template'].includes(body.type)){sent.push({to:body.to,[body.type]:body[body.type]});return {ok:true,json:async()=>({messages:[{id:'out-'+sent.length}]})};}
  return {ok:true,json:async()=>({success:true})};
 };
 const links=new Map([[DONO,{enabled:true,user_id:uuid(1),active_agent_id:uuid(11)}]]);
 const db={getWhatsAppLink:async from=>links.get(from)||null,listAgents:async()=>[{id:uuid(11),name:'Alpha'}],touchWaInbound:async()=>{},saveWaMsgRef:async()=>{},getWaMsgRef:async()=>null,
  consumeWaClaim:async(from,texto)=>texto==='CODIGO-123'?{link:true}:null};
 const lookupRecipient=from=>db.getWhatsAppLink(from);
 const done=async()=>!(await f.pool.query("SELECT 1 FROM mtr_harness.whatsapp_inbox WHERE state NOT IN ('completed','ignored','uncertain')")).rows.length;
 const estado=async id=>(await f.pool.query('SELECT state FROM mtr_harness.whatsapp_inbox WHERE wamid=$1',[id])).rows[0]?.state;
 let ligado=true,indisponivel='indisponível';const turnos=[],dono=[];let turno=async({mensagem})=>({text:'público: '+mensagem});
 // extras: the extra numbers registered now (id → {phoneId, token}); extraOn: whether their assistant answers.
 const extras=new Map();let extraOn=true;
 const publico={atende:async number=>number?extraOn:ligado,turno:async({onAnswer,...m})=>{turnos.push(m);return turno({...m,onAnswer});},unavailableReply:number=>number?'fechado':indisponivel,
  numbers:()=>[...extras.keys()],number:id=>extras.get(id)||null};
 const inbox=createWaInbox(f.pool,{seal:encryptSecret,open:decryptSecret,lookupRecipient});t.after(()=>inbox.release());
 const h=createWhatsAppHandler({inbox,db,publico,
  loadAgent:async(id,user)=>user===uuid(1)&&id===uuid(11)?{id,name:'Alpha'}:null,runConversation:async(a,u,text)=>{dono.push(text);return {text:'dono: '+text};}});
 handlers.push(h);await h.start();
 const chegar=async(...msgs)=>{await h.accept(payload(msgs));await h.process(payload(msgs));await until(done);};
 // The messages of one payload reach the merge one inbox claim apart. Where they have to
 // become one turn, the wait is long enough for a slow machine not to split them.
 const together=async fn=>{const before=process.env.WA_PUBLIC_MERGE_MS;process.env.WA_PUBLIC_MERGE_MS='500';try{return await fn();}finally{process.env.WA_PUBLIC_MERGE_MS=before;}};

 await t.test('chopped-up messages become one turn; whatever arrives during the turn joins the next one',async()=>{
  let soltar;const lento=new Promise(r=>{soltar=r;});
  turno=async({mensagem})=>{if(mensagem.startsWith('primeira'))await lento;return {text:'público: '+mensagem};};
  const a=msg(CLIENTE,'primeira'),b=msg(CLIENTE,'segunda'),c=msg(CLIENTE,'terceira'),d=msg(CLIENTE,'quarta');
  await together(async()=>{await h.accept(payload([a,b]));await h.process(payload([a,b]));await until(async()=>turnos.length===1);});
  await h.accept(payload([c]));await h.process(payload([c]));await wait(80);
  await h.accept(payload([d]));await h.process(payload([d]));await wait(150);
  assert.deepEqual(sent,[]);assert.equal(turnos.length,1);soltar();await until(done);
  assert.deepEqual(sent.map(s=>s.text),['público: primeira\nsegunda','público: terceira\nquarta']);
  assert.deepEqual(turnos.map(x=>x.endereco),[CLIENTE,CLIENTE]);
  for(const m of [a,b,c,d])assert.equal(await estado(m.id),'completed');
  assert.deepEqual(dono,[]);
  turno=async({mensagem})=>({text:'público: '+mensagem});
 });
 await t.test('the WhatsApp profile name beside the messages reaches the turn; without one, nothing',async()=>{
  const named=(messages,contacts)=>({entry:[{changes:[{value:{metadata:{phone_number_id:'synthetic-phone'},contacts,messages}}]}]});
  turnos.length=0;sent.length=0;
  const a=msg(CLIENTE,'com nome'),ana=[{wa_id:CLIENTE,profile:{name:'  Ana   Lima '}}];
  await h.accept(named([a],ana));await h.process(named([a],ana));await until(done);
  const b=msg(CLIENTE,'sem nome');await chegar(b);
  const c=msg(CLIENTE,'outro perfil'),outros=[{wa_id:'5511000000009',profile:{name:'Outra'}},{wa_id:CLIENTE,profile:{name:''}}];
  await h.accept(named([c],outros));await h.process(named([c],outros));await until(done);
  assert.deepEqual(turnos,[{endereco:CLIENTE,mensagem:'com nome',profileName:'Ana Lima'},{endereco:CLIENTE,mensagem:'sem nome'},{endereco:CLIENTE,mensagem:'outro perfil'}]);
  for(const m of [a,b,c])assert.equal(await estado(m.id),'completed');
  turnos.length=0;sent.length=0;
 });

 await t.test('linked owner follows their own flow; connection code works before public support',async()=>{
  sent.length=0;turnos.length=0;
  await chegar(msg(DONO,'oi do dono'));await until(async()=>sent.length===1);
  assert.deepEqual(sent.map(s=>s.text),['dono: oi do dono']);
  await chegar(msg(CLIENTE,'CODIGO-123'));
  assert.match(sent[1].text,/Número confirmado/);assert.deepEqual(turnos,[]);
 });
 await t.test('non-text: fixed reply with no turn; reaction: nothing',async()=>{
  sent.length=0;
  await chegar(msg(CLIENTE,null,{type:'audio',text:undefined,audio:{id:'m1'}}),msg(CLIENTE,null,{type:'reaction',text:undefined,reaction:{emoji:'👍'}}));
  assert.equal(sent.length,1);assert.match(sent[0].text,/só consigo ler mensagens de texto/);assert.deepEqual(turnos,[]);
 });
 await t.test('a photo goes with the turn when the assistant asked for it; one it did not ask for, or that is not an image, is left out as before',async()=>{
  let asked=true;
  turno=async({mensagem,imagens})=>imagens?(asked?{text:'viu: '+mensagem}:{text:null,motivo:'photo_not_requested'}):{text:'público: '+mensagem};
  const photo=(id,caption)=>msg(CLIENTE,null,{type:'image',text:undefined,image:{id,...(caption?{caption}:{})}});
  const reset=()=>{sent.length=0;turnos.length=0;};
  reset();await chegar(photo('photo-ok'));
  assert.equal(turnos.length,1);assert.deepEqual(turnos[0].imagens,[{mimeType:'image/jpeg',data:JPEG.toString('base64')}]);
  assert.match(turnos[0].mensagem,/enviou uma foto/);assert.match(sent[0].text,/^viu: /);
  reset();await together(()=>chegar(msg(CLIENTE,'segue'),photo('photo-ok','meu diploma')));
  assert.deepEqual(turnos.map(x=>x.mensagem),['segue\nmeu diploma']);
  asked=false;
  reset();await together(()=>chegar(msg(CLIENTE,'segue'),photo('photo-ok','meu diploma')));
  assert.deepEqual(turnos.map(x=>[x.mensagem,!!x.imagens]),[['segue\nmeu diploma',true],['segue',false]]);
  assert.deepEqual(sent.map(x=>x.text),['público: segue']);
  reset();await chegar(photo('photo-ok'));
  assert.equal(turnos.length,1);assert.match(sent[0].text,/só consigo ler mensagens de texto/);
  asked=true;
  reset();await chegar(photo('photo-bad'));
  assert.deepEqual(turnos,[]);assert.match(sent[0].text,/só consigo ler mensagens de texto/);
  turno=async({mensagem})=>({text:'público: '+mensagem});
 });
 await t.test('a PDF where a photo was asked for goes with the turn as its first page in PNG; one not asked for, or not a PDF, is left out',async()=>{
  let asked=true;
  turno=async({mensagem,imagens})=>imagens?(asked?{text:'viu: '+mensagem}:{text:null,motivo:'photo_not_requested'}):{text:'público: '+mensagem};
  const pdf=(id,caption,extra={})=>msg(CLIENTE,null,{type:'document',text:undefined,document:{id,mime_type:'application/pdf',filename:'diploma.pdf',...(caption?{caption}:{}),...extra}});
  const reset=()=>{sent.length=0;turnos.length=0;};
  reset();await chegar(pdf('pdf-ok'));
  assert.equal(turnos.length,1);assert.equal(turnos[0].imagens.length,1);assert.equal(turnos[0].imagens[0].mimeType,'image/png');
  assert.equal(Buffer.from(turnos[0].imagens[0].data,'base64').subarray(1,4).toString(),'PNG');
  assert.match(turnos[0].mensagem,/enviou um arquivo/);assert.match(sent[0].text,/^viu: /);
  reset();await chegar(pdf('pdf-ok','meu diploma',{mime_type:'application/octet-stream'}));
  assert.deepEqual(turnos.map(x=>[x.mensagem,!!x.imagens]),[['meu diploma',true]]);
  reset();await chegar(pdf('pdf-bad'));
  assert.deepEqual(turnos,[]);assert.match(sent[0].text,/só consigo ler mensagens de texto/);
  reset();await chegar(msg(CLIENTE,null,{type:'document',text:undefined,document:{id:'pdf-ok',mime_type:'text/plain',filename:'nota.txt'}}));
  assert.deepEqual(turnos,[]);assert.match(sent[0].text,/só consigo ler mensagens de texto/);
  asked=false;
  reset();await together(()=>chegar(msg(CLIENTE,'segue'),pdf('pdf-ok')));
  assert.deepEqual(turnos.map(x=>[x.mensagem,!!x.imagens]),[['segue',true],['segue',false]]);
  assert.deepEqual(sent.map(x=>x.text),['público: segue']);
  turno=async({mensagem})=>({text:'público: '+mensagem});
 });
 await t.test('plugin outputs: text, image, link button and template, in order; data only as its reserve',async()=>{
  sent.length=0;
  turno=async()=>({text:'versão em texto',saidas:[{tipo:'texto',texto:'Oi!'},{tipo:'imagem',url:'https://x.example/a.jpg',legenda:'Blusa'},
   {tipo:'botao',texto:'Prove agora',rotulo:'Provar',url:'https://x.example/p'},{tipo:'botao',texto:'Batom',rotulo:'Ver',url:'https://x.example/b',imagem:'https://x.example/b.jpg'},{tipo:'template',nome:'boas_vindas',idioma:'pt_BR',componentes:[]},
   {tipo:'replies',texto:'Batom Rose',replies:[{rotulo:'Comprar agora',texto:'Comprar agora: Batom Rose'},{rotulo:'Pôr na sacola',texto:'Pôr na sacola: Batom Rose'}]},
   {tipo:'data',nome:'produto',data:{id:1}},{tipo:'data',nome:'produto',data:{id:2},reserva:'Rose lipstick'}]});
  const m=msg(CLIENTE,'oi');await chegar(m);
  assert.deepEqual(sent,[{to:CLIENTE,text:'Oi!'},{to:CLIENTE,image:{link:'https://x.example/a.jpg',caption:'Blusa'}},
   {to:CLIENTE,interactive:{type:'cta_url',body:{text:'Prove agora'},action:{name:'cta_url',parameters:{display_text:'Provar',url:'https://x.example/p'}}}},
   {to:CLIENTE,interactive:{type:'cta_url',header:{type:'image',image:{link:'https://x.example/b.jpg'}},body:{text:'Batom'},action:{name:'cta_url',parameters:{display_text:'Ver',url:'https://x.example/b'}}}},
   {to:CLIENTE,template:{name:'boas_vindas',language:{code:'pt_BR'}}},
   {to:CLIENTE,text:'Batom Rose\n[Comprar agora | Pôr na sacola]'},{to:CLIENTE,text:'Rose lipstick'}]);
  assert.equal(await estado(m.id),'completed');
  turno=async({mensagem})=>({text:'público: '+mensagem});
 });
 await t.test('a pace from the plugin: read and "typing…" only when an answer is coming; each bubble after the first waits by its length',async()=>{
  sent.length=0;reads.length=0;
  const pause={perCharMs:10,minMs:150,maxMs:400};
  turno=async({mensagem,onAnswer})=>{
   if(mensagem==='held')return {text:null,motivo:'held'};
   onAnswer({typing:true,pause});
   return {text:'x',saidas:[{tipo:'texto',texto:'Oi!'},{tipo:'texto',texto:'a'.repeat(30)},{tipo:'botao',texto:'b'.repeat(100),rotulo:'Ver',url:'https://x.example/p'}]};};
  // A person from the team holds the conversation: no answer, so no read mark and no "typing…".
  await chegar(msg(CLIENTE,'held'));
  assert.deepEqual([sent,reads],[[],[]]);
  const a=msg(CLIENTE,'oi'),b=msg(CLIENTE,'tudo bem?');times.length=0;await together(()=>chegar(a,b));
  assert.deepEqual(sent.map(x=>x.text??x.interactive.body.text),['Oi!','a'.repeat(30),'b'.repeat(100)]);
  // The last message of the batch: once when the answer is coming, once for each wait.
  assert.deepEqual(reads,[['synthetic-phone',b.id],['synthetic-phone',b.id],['synthetic-phone',b.id]]);
  const gaps=[times[1]-times[0],times[2]-times[1]];
  assert.ok(gaps[0]>=280&&gaps[1]>=380,`30 characters wait 300 ms and 100 wait the 400 ms limit, got ${gaps}`);
  // A pace alone, without "typing…": the bubbles wait and nothing is marked as read.
  sent.length=0;reads.length=0;times.length=0;
  turno=async({onAnswer})=>{onAnswer({typing:false,pause});return {text:'Um parágrafo.'};};
  await chegar(msg(CLIENTE,'oi'));
  assert.deepEqual([sent.map(x=>x.text),reads],[['Um parágrafo.'],[]]);
  // No pace: everything leaves at once, as before.
  sent.length=0;times.length=0;
  turno=async()=>({text:'x',saidas:[{tipo:'texto',texto:'Oi!'},{tipo:'texto',texto:'a'.repeat(30)}]});
  await chegar(msg(CLIENTE,'oi'));
  assert.ok(sent.length===2&&times[1]-times[0]<100&&!reads.length,'no pace, no wait');
  // The process is closing: what is left goes out without waiting.
  let closing=false;const pace=bubblePacer({perCharMs:0,minMs:5000,maxMs:5000},{skip:()=>closing});
  const t0=Date.now();await pace(10);closing=true;await pace(10);
  assert.ok(Date.now()-t0<1000,'a closing process does not wait');
  // The person writes again during the reply: the wait under way ends, what is left goes out
  // at once and the new message gets its turn. A reaction is not writing.
  sent.length=0;
  const long={perCharMs:0,minMs:2500,maxMs:2500};
  turno=async({mensagem,onAnswer})=>{onAnswer({typing:false,pause:long});
   return mensagem==='long'?{text:'x',saidas:['one','two','three'].map(texto=>({tipo:'texto',texto}))}:{text:'público: '+mensagem};};
  const arrive=async m=>{await h.accept(payload([m]));await h.process(payload([m]));};
  await arrive(msg(CLIENTE,'long'));await until(async()=>sent.length===1);
  await arrive(msg(CLIENTE,null,{type:'reaction',text:undefined,reaction:{emoji:'👍'}}));await wait(400);
  assert.equal(sent.length,1,'a reaction does not end the wait');
  const t1=Date.now();await arrive(msg(CLIENTE,'wait'));await until(async()=>sent.length===4);
  assert.ok(Date.now()-t1<1500,'the rest left without the two waits');
  assert.deepEqual(sent.map(x=>x.text),['one','two','three','público: wait']);await until(done);
  turno=async({mensagem})=>({text:'público: '+mensagem});
 });
 await t.test('a rejected output falls back to its backup text; with an image, the next one waits for delivery',async()=>{
  sent.length=0;process.env.WA_DELIVERY_WAIT_MS='3000';t.after(()=>{process.env.WA_DELIVERY_WAIT_MS='0';});
  turno=async()=>({text:'x',saidas:[{tipo:'template',nome:'recusado',idioma:'pt_BR',componentes:[],reserva:'Opções: 1. Blusa'},
   {tipo:'imagem',url:'https://x.example/a.jpg',reserva:'Foto: https://x.example/a.jpg'},{tipo:'texto',texto:'Gostou?'}]});
  const m=msg(CLIENTE,'oi');await h.accept(payload([m]));await h.process(payload([m]));
  await until(async()=>sent.length===2);await wait(100);assert.equal(sent.length,2,'the text waits for the photo delivery');
  await h.process({entry:[{changes:[{value:{statuses:[{id:'out-2',status:'failed',recipient_id:CLIENTE,errors:[{code:131053}]}]}}]}]});
  await until(done);
  assert.deepEqual(sent.map(x=>x.text??Object.keys(x)[1]),['Opções: 1. Blusa','image','Foto: https://x.example/a.jpg','Gostou?']);
  turno=async({mensagem})=>({text:'público: '+mensagem});
 });
 await t.test('a turn that fails: nothing sent and the input stays uncertain (no retry)',async()=>{
  sent.length=0;turno=async()=>{throw Error('modelo fora');};const m=msg(CLIENTE,'vai falhar');
  await chegar(m);assert.deepEqual(sent,[]);assert.equal(await estado(m.id),'uncertain');
  turno=async({mensagem})=>({text:'público: '+mensagem});
 });
 await t.test('off but set up: the neutral reply, never the login message; no public turn',async()=>{
  sent.length=0;turnos.length=0;ligado=false;
  await chegar(msg(CLIENTE,'oi'));assert.deepEqual(sent.map(s=>s.text),['indisponível']);assert.deepEqual(turnos,[]);
 });
 await t.test('no public support here: the login message, no public turn',async()=>{
  sent.length=0;indisponivel=null;
  await chegar(msg(CLIENTE,'oi'));assert.match(sent[0].text,/faça login/);assert.deepEqual(turnos,[]);
 });
 await t.test('an extra number: its sender goes to public support even with an account, and the reply leaves through it',async()=>{
  const reset=()=>{sent.length=0;turnos.length=0;dono.length=0;routes.length=0;};
  const to=(...parts)=>({entry:[{changes:parts.map(([number,...messages])=>({value:{metadata:{phone_number_id:number},messages}}))}]});
  const arrive=async p=>{await h.accept(p);await h.accept(p);await h.process(p);await until(done);}; // Meta's retry repeats none
  reset();ligado=true;indisponivel='indisponível';
  extras.set('extra-shop',{phoneId:'extra-shop',token:'shop-token'});extras.set('extra-kiosk',{phoneId:'extra-kiosk',token:null});
  // The owner writes to the shop's number; the same customer writes to the kiosk's and to the installation's.
  const a=msg(DONO,'oi na loja'),b=msg(CLIENTE,'oi no quiosque'),c=msg(CLIENTE,'oi no principal');
  await arrive(to(['extra-shop',a],['extra-kiosk',b],['synthetic-phone',c]));
  const byText=(x,y)=>String(x.mensagem??x[3]).localeCompare(String(y.mensagem??y[3]));
  assert.deepEqual([...turnos].sort(byText),[{endereco:DONO,mensagem:'oi na loja',numero:'extra-shop'},{endereco:CLIENTE,mensagem:'oi no principal'},{endereco:CLIENTE,mensagem:'oi no quiosque',numero:'extra-kiosk'}]);
  assert.deepEqual([...routes].sort(byText),[['extra-shop','Bearer shop-token',DONO,'público: oi na loja'],['synthetic-phone','Bearer synthetic',CLIENTE,'público: oi no principal'],
   ['extra-kiosk','Bearer synthetic',CLIENTE,'público: oi no quiosque']]);
  assert.deepEqual(dono,[]);
  for(const m of [a,b,c])assert.equal(await estado(m.id),'completed');
  // The owner on the installation's number is still the owner.
  reset();await chegar(msg(DONO,'oi do dono'));await until(async()=>sent.length===1);
  assert.deepEqual([dono,turnos,routes],[['oi do dono'],[],[['synthetic-phone','Bearer synthetic',DONO,'dono: oi do dono']]]);
  // Its assistant is off: the neutral reply, through that number.
  reset();extraOn=false;await arrive(to(['extra-kiosk',msg(CLIENTE,'oi')]));
  assert.deepEqual([turnos,routes],[[],[['extra-kiosk','Bearer synthetic',CLIENTE,'fechado']]]);
  // A number that is not registered (any more) is somebody else's: not admitted, not answered.
  reset();extraOn=true;extras.delete('extra-shop');const gone=msg(CLIENTE,'oi na loja');
  await arrive(to(['extra-shop',gone],['never-registered',msg(CLIENTE,'oi')]));await wait(150);
  assert.deepEqual([turnos,sent,await estado(gone.id)],[[],[],undefined]);
 });
});
