// CI-only, bounded ConPTY check. No Desktop, installed CLI, login, API key or model call.
import {createRequire} from 'node:module'
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {NativeTerminalManager} from '../src/terminal-manager.ts'
import {nativePtyAdapter,waitProcessAbsent} from '../src/session-lifecycle.ts'

if(process.platform!=='win32'||process.env.NATIVE_SMOKE_CONSOLE!=='ci')throw new Error('explicit Windows CI-only console smoke required')
if(!process.env.RUNNER_TEMP)throw new Error('requires the ephemeral CI runner directory')
const root=path.join(process.env.RUNNER_TEMP,'native-console-probe');const reportDir=path.join(root,'report')
const realpath=realpathSync(mkdtempSync(path.join(root,'probe-')))
const evidence={scope:'Windows ConPTY adapter, isolated console child and fake CLI arguments; no Desktop or installed CLI',controls:{},ok:false}
const emit=(name,detail)=>console.log('NATIVE_DIAG_STAGE '+name+' '+JSON.stringify(detail??{}))
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
function save(status){mkdirSync(reportDir,{recursive:true});writeFileSync(path.join(reportDir,'native-console-evidence.json'),JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence));process.exit(status)}
async function main(){
 let row,s,unsubscribe,pty,backend,m,creating=Boolean(process.env.GITHUB_ACTIONS)
 try{
  pty=createRequire(import.meta.url)('node-pty');backend=nativePtyAdapter(pty,'win32')
  emit('load',{exports:Object.keys(pty).sort(),platform:process.platform})
  const readyMarker=chunk=>Buffer.from(chunk).toString('utf8').includes('ready')
  const marker=chunk=>Buffer.from(chunk).toString('utf8').includes('echo=')&&!(/[\u0000-\u0008]/.test(Buffer.from(chunk).toString('utf8').split('echo=').at(-1)))
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  m=new NativeTerminalManager(backend,{claudePath:process.execPath,codexPath:process.execPath,agyPath:process.execPath,graceMs:6000,
   presetOverride:{claude:{args:['-e','process.stdout.write("ready\\r\\n");process.stdin.on("data",d=>{process.stdout.write("echo="+d.toString("hex")+"\\r\\n");process.exit(0)})']}},
   releaseExited:async(id,pid)=>{evidence.controls.releaseObservation='only-observed-CI-terminal-pid';emit('reap-started',{id,pid});await waitProcessAbsent(pid,1000);let port=null;try{port=pty.open(pid,100,24);await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('port closed')),1000);port.onExit(()=>{clearTimeout(timer);resolve()});port.onData(()=>{});port.onError(error=>{clearTimeout(timer);reject(error)});port.kill()});port=null;evidence.controls.nativePortRelease='released'}catch(error){evidence.controls.nativePortRelease='unconfirmed';try{port?.kill?.()}catch{};throw error}}})
  emit('init',{manager:true})
  const reqs={claude:{cwd:realpath,cols:80,rows:24},codex:{cwd:realpath,cols:80,rows:24},agy:{cwd:realpath,cols:80,rows:24}}
  let row
  if(creating){
   emit('create-asked')
   const watch=new Promise(resolve=>setTimeout(()=>resolve('__create_timeout__'),25000))
   const result=await Promise.race([m.createSession({...reqs.claude,preset:'claude'}).then(value=>({value})),watch.then(value=>({timeout:value}))])
   if(result.timeout)throw new Error('CI watchdog: native createSession still pending after 25s')
   row=result.value
  } else {
   row=await m.createSession({...reqs.claude,preset:'claude'})
   creating=false
  }
  emit('create-returned',{id:row.id,pid:row.pid})
  s=m.getSession(row.id);if(s?.status!=='running'||!(s.pid>0))throw new Error('no native session')
  const seen=[];unsubscribe=m.subscribe(row.id,e=>{if(e.type==='output')seen.push(Buffer.from(e.bytes))})
  let deadline=Date.now()+7000;while(Date.now()<deadline&&!seen.some(readyMarker))await delay(25)
  if(!seen.length)throw new Error('no native PTY output');evidence.controls.output={chunks:seen.length,totalBytes:seen.reduce((n,b)=>n+b.length,0)}
  if(!seen.some(readyMarker))throw new Error('native output did not reach ready before timeout; avoid sending into unresolved prompt')
  emit('ready-observed')
  for(const input of ['a','\r']){await delay(80);m.write(row.id,Buffer.from(input))}
  deadline=Date.now()+4000;while(Date.now()<deadline&&!(seen.some(marker)&&m.getSession(row.id)?.status==='exited'))await delay(25)
  const tail=Buffer.concat(seen).toString('utf8');if(!tail.includes('echo=61'))throw new Error('missing exact stdin echo evidence');evidence.controls.inputAck=true
  emit('exact-input-observed')
  if(m.getSession(row.id)?.status!=='exited'){evidence.controls.cleanup='unconfirmed';throw new Error('process has not reported exit; close may legitimately refuse unconfirmed cleanup')}
  emit('exit-reported')
  let closing
  try{closing=m.releaseExited?m.releaseExited(row.id):m.closeSession(row.id)}catch(error){closing=Promise.reject(error)}
  try{await closing;unsubscribe?.();unsubscribe=undefined;if(m.getSession(row.id))throw new Error('session remained after confirmed close');evidence.controls.cleanup='confirmed';evidence.ok=true}
  catch(error){const retained=m.hasCleanupFailure()&&Boolean(m.getSession(row.id));evidence.controls.cleanup=retained?'unconfirmed-retained':'unexpected-close-failure';evidence.error=String(error?.message??error)}
 }catch(error){evidence.error=String(error?.message??error);if(row&&m.getSession(row.id)){unsubscribe?.();unsubscribe=undefined;evidence.controls.cleanup='requires native inspection';evidence.pid=m.getSession(row.id)?.pid}}
 const watchdog=evidence.error?.startsWith('CI watchdog:')||(creating&&evidence.error)
 save(watchdog?3:['unconfirmed-retained','requires native inspection'].includes(evidence.controls.cleanup)?2:evidence.ok?0:1)
}
process.on('uncaughtException',error=>{evidence.error=String(error?.message??error);save(1)})
process.on('unhandledRejection',error=>{evidence.error=String(error?.message??error);save(1)})
void main().catch(error=>{evidence.error=String(error?.message??error);save(1)})
