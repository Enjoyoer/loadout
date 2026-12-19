// secret-run suppresses stdout. Reserve the output before any possible dispatch.
'use strict';
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {spawnSync}=require('node:child_process');
function exists(file){
  try{fs.statSync(file);return true}
  catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')return false;throw e}
}
// Native form: email|phone|ebay|whatsapp <tool> [key=value|key=@file|key=-]...; prints the JSON result.
if(process.argv[2]==='--run'){
  let [name,tool='',...pairs]=process.argv.slice(3), args={};
  if(name==='gmail'){console.error('gmail was renamed: use `email <tool> ...`');process.exit(2)}  // old name: no ungated path to the server
  if(['--help','-h'].includes(tool))tool='';  // --help lists the tools and their schemas
  const server=name==='whatsapp'&&tool==='send_message'?'whatsapp-send':{phone:'bland-phone',ebay:'ebay-analyze',email:'gmail'}[name]||name;
  for(const a of pairs){const i=a.indexOf('=');if(i<1){console.error('arguments are key=value');process.exit(2)}
    const v=a.slice(i+1);args[a.slice(0,i)]=v==='-'?fs.readFileSync(0,'utf8'):v[0]==='@'?fs.readFileSync(v.slice(1),'utf8'):v}
  // `<cmd> draft...` voices text=<intent> with the sample skill (verbatim=1 keeps the user's words). Only WhatsApp drafts
  // are stored locally; email and SMS drafts live on their servers. The send tool takes draft=<id> and sends exactly that draft (dry=1 previews it).
  // Raw server names and wrapper aliases must share the same gate.
  name={'bland-phone':'phone','whatsapp-send':'whatsapp',gmail:'email'}[server]||name;
  const gate={whatsapp:['draft','send_message','text'],phone:['draft_sms','send_sms','message'],email:['draft','send','body']}[name];
  const sms=name==='phone'&&[gate[0],gate[1],'discard'].includes(tool.replace(/^phone_/,''));
  if(sms)tool=tool.replace(/^phone_/,'');
  const serverDraft=name==='email'||sms;
  const drafts=name==='whatsapp'&&path.join(os.homedir(),'.cache','send-drafts',name);
  if(serverDraft){delete args._draftProject;delete args.project}
  if(gate&&tool===gate[0]){
    if(!args.text){console.error(`usage: ${name} ${gate[0]} <${gate[1]} fields> text=<what to say> [verbatim=1]`);process.exit(2)}
    const {text,verbatim,...call}=args;
    (verbatim==='1'?Promise.resolve({text}):voice(name,call,text)).then(out=>{
      call[gate[2]]=out.text;
      const meta={voice:verbatim==='1'?'verbatim':'sample',...(out.note?{note:out.note}:{})};
      if(serverDraft){
        if(process.env.PASEO_AGENT_ID){
          try{
            const agents=JSON.parse(spawnSync('paseo',['ls','--json'],{shell:process.platform==='win32',encoding:'utf8',timeout:5000,maxBuffer:8388608}).stdout);
            const labels=agents.find(a=>a.id===process.env.PASEO_AGENT_ID)?.labels;
            call.project=labels?.project||agents.find(a=>a.id===labels?.['paseo.parent-agent-id'])?.labels?.project;
          }catch{} // Outside a reachable Paseo daemon the checker uses its default.
        }
        return dispatch(server,tool,call,null,meta);
      }
      const id=require('node:crypto').createHash('sha256').update(JSON.stringify(call)).digest('hex').slice(0,12);
      fs.mkdirSync(drafts,{recursive:true,mode:0o700});
      fs.writeFileSync(path.join(drafts,id+'.json'),JSON.stringify(call),{mode:0o600});
      console.log(JSON.stringify({draft:id,...meta,...call}));
    },e=>{console.error(`${name} ${gate[0]}: ${e.message}`);process.exitCode=1});
    return;
  }
  if(serverDraft)return dispatch(server,tool,args);
  if(gate&&tool==='discard'){
    if(Object.keys(args).some(k=>k!=='draft')||!/^[0-9a-f]{12}$/.test(args.draft||'')){console.error(`${name} discard takes only draft=<id> from \`${name} ${gate[0]}\``);process.exit(2)}
    const f=path.join(drafts,args.draft+'.json');
    if(!exists(f)){console.error('no such draft (sent or discarded already, or drafted on another host)');process.exit(2)}
    fs.unlinkSync(f);console.log(JSON.stringify({discarded:args.draft}));return;
  }
  let sent=null;
  if(gate&&tool===gate[1]){
    if(Object.keys(args).some(k=>!['draft','dry'].includes(k))||!/^[0-9a-f]{12}$/.test(args.draft||'')){console.error(`${name} ${gate[1]} takes only draft=<id> from \`${name} ${gate[0]}\` (and dry=1); show the user the draft first`);process.exit(2)}
    sent=path.join(drafts,args.draft+'.json');
    if(!exists(sent)){console.error('no such draft (sent already, or drafted on another host)');process.exit(2)}
    const d=JSON.parse(fs.readFileSync(sent,'utf8'));
    delete d._draftProject;
    if(args.dry==='1'){console.log(JSON.stringify({dry:true,would_send:d}));return}
    for(const k of Object.keys(args))delete args[k];
    Object.assign(args,d);
  }
  return dispatch(server,tool,args,sent);
}
function dispatch(server,tool,args,sent,meta){
  const windows=process.platform==='win32';
  const dir=windows?fs.mkdtempSync(path.join(os.tmpdir(),'mcp-')):null;
  try{
    if(/\s/.test(__filename))throw Error('install path has spaces');
    const cmd="node '"+__filename.replace(/\\/g,'/').replaceAll("'",windows?"''":"'\\''")+"'";
    const input=JSON.stringify({server,tool,args});
    let r,out;
    if(windows){
      // Windows PowerShell drops extra CRT descriptors when launching bws.
      fs.writeFileSync(path.join(dir,'kv.json'),input,{mode:0o600});
      const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>k.toLowerCase()!=='psmodulepath'));
      r=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'secret-run.ps1'),'--',cmd],{cwd:dir,encoding:'utf8',env});
      const file=path.join(dir,'result.json');
      if(exists(file))out=fs.readFileSync(file,'utf8');
    }else{
      r=spawnSync('secret-run',['--',cmd],{cwd:__dirname,input,encoding:'utf8',stdio:['pipe','pipe','pipe','pipe'],maxBuffer:67108864});
      out=r.output?.[3];
    }
    const result=out&&JSON.parse(out);
    if(result?.isError===true){
      console.error(out);
      process.exitCode=r.status||1;
      return;
    }
    if(meta&&result&&r.status===0){
      const {draft,...fields}=result;
      if(draft)out=JSON.stringify({draft,...meta,...fields});
    }
    if(out)console.log(out);else console.error((r.stdout||'')+(r.stderr||'')||'no result');
    process.exitCode=out?r.status??1:(r.status||1);
    if(sent&&r.status===0)fs.rmSync(sent,{force:true});
  }finally{if(dir)fs.rmSync(dir,{recursive:true,force:true})}
}
// Draft voice: the installed sample skill (with its references) as the system prompt, on the Pi runtime's own route.
function voice(name,call,text){
  const H=os.homedir(), skill=path.join(H,'.codex','skills','sample'), refs=path.join(skill,'references');
  const email=name==='email'?[path.join(H,'.codex','skills','email','SKILL.md')]:[];
  const rules=[path.join(skill,'SKILL.md'),...(exists(refs)?fs.readdirSync(refs).sort().map(f=>path.join(refs,f)):[]),...email].map(f=>fs.readFileSync(f,'utf8')).join('\n\n');
  const root=process.platform==='win32'?path.join(process.env.LOCALAPPDATA,'loadout','pi-1.0.0'):path.join(H,'.local','share','loadout-pi-1.0.0');
  const rt=JSON.parse(fs.readFileSync(path.join(root,'runtime.json'),'utf8'));
  const key=spawnSync(rt.python,[path.join(root,'credential.py'),path.join(root,'runtime.json')],{encoding:'utf8'}).stdout.trim();
  if(!key)return Promise.reject(Error('no fleet credential'));
  const base=JSON.parse(fs.readFileSync(path.join(root,'agent','models.json'),'utf8')).providers.fleet.baseUrl;
  // The user never uses em or en dashes: redraft once naming the error, then replace any left (before the user sees the draft).
  const ask=messages=>fetch(base.replace(/\/$/,'')+'/messages',{method:'POST',headers:{'content-type':'application/json','anthropic-version':'2023-06-01',[rt.credentialHeaders?.[0]||'X-Api-Key']:key},
    body:JSON.stringify({model:'claude-sonnet-5-5',max_tokens:2000,system:rules,messages})})
    .then(r=>r.json()).then(j=>{const t=j.content?.find(c=>c.type==='text')?.text?.trim();if(!t)throw Error(j.error?.message||'no draft');return t});
  const first=[{role:'user',content:`Write the ${{whatsapp:'WhatsApp message',phone:'text message (SMS)',email:'email body (body only, no subject line)'}[name]} for this ${name} call: ${JSON.stringify(call)}. Keep every fact exactly.\n\n${text}`}];
  const dash=/[\u2013\u2014]/;
  return ask(first).then(t=>!dash.test(t)?{text:t}:ask([...first,{role:'assistant',content:t},{role:'user',content:'That draft has an em or en dash, which the user never uses. Rewrite it with no dashes; use a comma or a period.'}])
    .then(t2=>!dash.test(t2)?{text:t2}:{text:t2.replace(/\s*[\u2013\u2014]\s*/g,', '),note:'dashes replaced with commas by rule'}));
}
const windows=process.platform==='win32';
const fd=windows?fs.openSync('result.json','wx',0o600):3;
// Without an inherited socket, Node can allocate fd 3 for its own FIFO.
if(!windows&&!fs.fstatSync(fd).isSocket())throw Error('missing result socket');
let dispatched=false, adapterError='invalid installation';
function invoke(){
  const root=path.join(os.homedir(),'.local/share/loadout/mcporter');
  const version=fs.readFileSync(path.join(root,'current'),'utf8').trim();
  if(!/^\d+\.\d+\.\d+$/.test(version))throw Error();
  const cli=path.join(root,'v'+version,'node_modules/mcporter/dist/cli.js');
  const config=path.join(__dirname,'mcporter.json'), {mcpServers}=require(config);
  let {server,tool,args}=JSON.parse(fs.readFileSync(windows?'kv.json':0,'utf8'));
  adapterError='invalid selector';
  if(!Object.hasOwn(mcpServers,server))throw Error();
  const key=mcpServers[server].headers.Authorization.slice(9,-1);
  const env=Object.fromEntries(['HOME','USERPROFILE','SystemRoot','TEMP','TMP','PATH',key].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  adapterError='missing bearer'; if(!env[key])throw Error();
  function run(args,input,timeout=90000){
    adapterError='transport failure';
    if(input!==undefined)dispatched='unknown';
    const r=spawnSync(process.execPath,[cli,'--config',config,...args,'--no-oauth'],{env,cwd:root,input,encoding:'utf8',maxBuffer:33554432,timeout:timeout+20000});
    if(r.error||r.signal||!r.stdout)throw Error();
    adapterError='unsafe response';if([r.stdout,r.stderr].some(s=>s?.includes(env[key])))throw Error();
    adapterError='invalid response';const json=JSON.parse(r.stdout);
    if(r.status!==0&&!json?.isError){adapterError='CLI failure';throw Error()}
    return {json,status:r.status||(json?.isError===true?1:0)};
  }
  const schema=run(['list',server,'--schema','--json']);
  if(!tool)return schema;
  const tools=schema.json.tools||[], pick=n=>tools.find(t=>t.name===n);
  const def=pick(tool)||pick('phone_'+tool)||(server==='bland-phone'&&tool==='call'?pick('phone'):undefined);
  adapterError='unknown tool';if(!def)throw Error();tool=def.name;
  adapterError='missing or invalid args.json';
  if(!args||Array.isArray(args)||typeof args!=='object')throw Error();
  const props=def.inputSchema?.properties||{};
  for(const k in args){const t=props[k]?.type;if(t&&t!=='string'){try{args[k]=JSON.parse(args[k])}catch{}}}
  if(tool==='phone_wait'&&Object.hasOwn(args,'maxSeconds')){
    adapterError='phone_wait maxSeconds must be an integer <=80';
    if(!Number.isSafeInteger(args.maxSeconds)||args.maxSeconds>80)throw Error();
  }
  const timeout=server==='ebay-analyze'?600000:90000;
  return run(['call',server+'.'+tool,'--args','-','--output','json','--timeout',String(timeout)],JSON.stringify(args),timeout);
}
let result;
try{result=invoke()}catch{result={json:{adapterError,dispatched},status:dispatched?21:20}}
try{fs.writeFileSync(fd,JSON.stringify(result.json));process.exitCode=result.status}finally{fs.closeSync(fd)}
