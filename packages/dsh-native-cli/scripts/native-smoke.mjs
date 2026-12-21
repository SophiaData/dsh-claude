// CI-only, isolated native ConPTY probe. No Desktop auth, model API, CLI login or user state.
import {createRequire} from 'node:module'
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {NativeTerminalManager} from '../src/terminal-manager.ts'
import {nativePtyAdapter} from '../src/session-lifecycle.ts'

if(process.platform!=='win32'||process.env.NATIVE_SMOKE_CONSOLE!=='ci')throw new Error('explicit Windows CI-only console smoke required')
if(!process.env.RUNNER_TEMP)throw new Error('requires the ephemeral CI runner directory')
const root=path.join(process.env.RUNNER_TEMP,'native-console-probe');const reportDir=path.join(root,'report')
if(!process.env.GITHUB_ACTIONS&&process.env.NATIVE_SMOKE_LOCAL_CONFIRMED!=='only-isolated-console')throw new Error('explicit confirmation required')
mkdirSync(root,{recursive:true})
const dir=realpathSync(mkdtempSync(path.join(root,'probe-'))),req=createRequire(import.meta.url)
const stage=(name,detail)=>console.log('NATIVE_DIAG_STAGE '+name+' '+JSON.stringify(detail??{}))
try{pty=req('node-pty');backend=nativePtyAdapter(pty,'win32');m=new NativeTerminalManager(backend,{
 claudePath:process.execPath,codexPath:process.execPath,agyPath:process.execPath,graceMs:6000,
 presetOverride:{claude:{args:['-e','process.stdout.write("ready\\r\\n");process.stdin.on("data",d=>{process.stdout.write("echo="+d.toString("hex")+"\\r\\n");process.exit(0)})']}}
});stage('load',{exports:Object.keys(pty).sort(),platform:process.platform})}catch(loadError){console.error(String(loadError?.message??loadError));process.exit(1)}
const reqs={claude:{cwd:dir,cols:80,rows:24},codex:{cwd:dir,cols:80,rows:24},agy:{cwd:dir,cols:80,rows:24}}
if(process.env.GITHUB_ACTIONS)setInterval(()=>stage('heartbeat',{creation:creating,active:row?m.getSession(row.id)?.status??null:null,resources:typeof process.getActiveResourcesInfo==='function'?process.getActiveResourcesInfo():null}),1000).unref()
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const marker=chunk=>Buffer.from(chunk).toString('utf8').includes('echo=')&&!(/[\u0000-\u0008]/.test(Buffer.from(chunk).toString('utf8').split('echo=').at(-1)))
const evidence={scope:'Windows native ConPTY adapter + packaged console process; fake CLI arguments, no installed CLI or Desktop',controls:{},ok:false}
let row,s,unsubscribe,pty,backend,m,creating=Boolean(process.env.GITHUB_ACTIONS)
try{
 if(creating){
  stage('create-asked')
  const timer=setTimeout(()=>evidence.error='CI watchdog: native createSession still pending after 25s',25000);timer.unref()
  try{row=await m.createSession({...reqs.claude,preset:'claude'})}finally{clearTimeout(timer)}
 }else{
  row=await m.createSession({...reqs.claude,preset:'claude'})
  creating=false
 }
 s=m.getSession(row.id);if(s?.status!=='running'||!(s.pid>0))throw new Error('no native session')
 if(creating)throw new Error('CI watchdog: create resolved after 25s; native capability remains unconfirmed')
 const seen=[];unsubscribe=m.subscribe(row.id,e=>{if(e.type==='output')seen.push(Buffer.from(e.bytes))})
 let deadline=Date.now()+7000;while(Date.now()<deadline&&!seen.some(marker))await delay(25)
 if(!seen.length)throw new Error('no native PTY output');evidence.controls.output={chunks:seen.length,totalBytes:seen.reduce((n,b)=>n+b.length,0)}
 if(!seen.some(marker))throw new Error('console output did not reach ready before timeout; avoid sending into unresolved prompt')
 for(const input of ['a','\r']){await delay(80);m.write(row.id,Buffer.from(input))}
 deadline=Date.now()+4000;while(Date.now()<deadline&&!(seen.some(marker)&&m.getSession(row.id)?.status==='exited'))await delay(25)
 const tail=Buffer.concat(seen).toString('utf8');if(!tail.includes('echo=61'))throw new Error('missing exact stdin echo evidence');evidence.controls.inputAck=true
 if(m.getSession(row.id)?.status!=='exited'){evidence.controls.cleanup='unconfirmed';throw new Error('process has not reported exit; close may legitimately refuse unconfirmed cleanup')}
 try{await m.closeSession(row.id);unsubscribe?.();unsubscribe=undefined;if(m.getSession(row.id))throw new Error('session remained after confirmed close');evidence.controls.cleanup='confirmed';evidence.ok=true}
 catch(error){
  const retained=m.hasCleanupFailure()&&Boolean(m.getSession(row.id));evidence.controls.cleanup=retained?'unconfirmed-retained':'unexpected-close-failure';evidence.error=String(error?.message??error)
 }
}catch(e){evidence.error=String(e.message??e);if(row&&m.getSession(row.id)){unsubscribe?.();unsubscribe=undefined;evidence.controls.cleanup='requires native inspection';evidence.pid=m.getSession(row.id)?.pid}}
finally{mkdirSync(reportDir,{recursive:true});writeFileSync(path.join(reportDir,'native-console-evidence.json'),JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence));if(evidence.error?.startsWith('CI watchdog:')||(creating&&evidence.error))process.exitCode=3;else if(evidence.controls.cleanup==='unconfirmed-retained'||evidence.controls.cleanup==='requires native inspection')process.exitCode=2;else if(!evidence.ok)process.exitCode=1;const forcedFailure=process.exitCode;setTimeout(()=>process.exit(forcedFailure??0),100).unref()}
