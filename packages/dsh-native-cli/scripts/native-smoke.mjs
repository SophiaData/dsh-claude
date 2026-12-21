// CI-only, bounded ConPTY check. No Desktop, installed CLI, login, API key or model call.
import {createRequire} from 'node:module'
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {NativeTerminalManager} from '../src/terminal-manager.ts'
import {waitProcessAbsent} from '../src/session-lifecycle.ts'

if(process.platform!=='win32'||process.env.NATIVE_SMOKE_CONSOLE!=='ci')throw new Error('explicit Windows CI-only console smoke required')
if(!process.env.RUNNER_TEMP)throw new Error('requires the ephemeral CI runner directory')
const root=path.join(process.env.RUNNER_TEMP,'native-console-probe');const reportDir=path.join(root,'report')
const realpath=realpathSync(mkdtempSync(path.join(root,'probe-')))
const evidence={scope:'Windows ConPTY adapter, isolated console child and fake CLI arguments; no Desktop or installed CLI',controls:{},ok:false}
const emit=(name,detail)=>console.log('NATIVE_DIAG_STAGE '+name+' '+JSON.stringify(detail??{}))
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
let snapshot=()=>({exports:[],platform:process.platform})
function save(status){const controls={...evidence.controls};mkdirSync(reportDir,{recursive:true});writeFileSync(path.join(reportDir,'native-console-evidence.json'),JSON.stringify({...evidence,controls},null,2)+'\n');console.log(JSON.stringify({...evidence,controls}));process.exit(status)}
async function main(){
 let row,s,unsubscribe,pty,backend,m,creating=Boolean(process.env.GITHUB_ACTIONS)
 try{
  pty=createRequire(import.meta.url)('node-pty')
  if(typeof pty.spawn!=='function'||typeof pty.fork!=='function'||typeof pty.open!=='function')throw new Error('native fork binding unavailable; do not launch through a partial adapter')
  let exits=0
  snapshot=()=>({exports:Object.keys(pty??{}).sort(),alias:pty?.spawn===pty?.fork,terminalPid:pty?.process?.pid,exits,platform:process.platform})
  const backend={
   spawn(argv,cwd,env,cols,rows){return pty.fork(argv[0],argv.slice(1),{name:'xterm-256color',cols,rows,cwd,env})},
   async terminate(p,ms){
    if(typeof p.terminate!=='function'||p.listenerCount?.('error')===0&&typeof p.onError!=='function')throw new Error('native termination callbacks unavailable')
    if(typeof p.pid!=='number'||!Number.isSafeInteger(p.pid)||p.pid<=0)throw new Error('native terminal lacks a positive pid')
    p.terminate(true)
    if(typeof p.onExit==='function'&&p.pid!==p.process?.pid)throw new Error('fork exit is not bound to kill pid; retain evidence')
    return new Promise((resolve,reject)=>{
     let settled=false,timer=null
     const settle=error=>{if(settled)return;settled=true;if(timer!==null)clearTimeout(timer);p.off('exit',onStop);if(!error){p.removeAllListeners('error');p.removeAllListeners('data');p.removeAllListeners('exit')};error?reject(new Error('native fork did not acknowledge termination',{cause:error})):resolve()}
     const onStop=({exitCode})=>{if(exitCode!==0){settle(new Error('native fork reported a nonzero exit'));return}const result=pty.open(p.pid,100,24);let released=false
      result.onExit(()=>{if(released)return;released=true;try{result.kill()}catch{}settle()})
      result.onData(()=>{});result.onError(settle)
     }
     exits++;p.on('exit',onStop)
     timer=setTimeout(()=>settle(new Error('native fork acknowledgement timed out')),ms)
    })
   }
  }
  emit('load',{exports:Object.keys(pty).sort(),platform:process.platform})
  const readyMarker=chunk=>Buffer.from(chunk).toString('utf8').includes('ready')
  // ConPTY delivered the typed a + Enter as the canonical UTF-8 text line
  // "a\r\n", so the fake CLI's hex output is 610d0a (not the raw key bytes).
  // Check the ordered concatenation; PTY chunk boundaries are not protocol
  // frame boundaries. This remains an exact input match, not a loose echo.
  const expectedEcho=/echo=610d0a(?:\r?\n|$)/
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  m=new NativeTerminalManager(backend,{claudePath:process.execPath,codexPath:process.execPath,agyPath:process.execPath,graceMs:6000,
   presetOverride:{claude:{args:['-e','process.stdout.write("ready\\r\\n");process.stdin.on("data",d=>{process.stdout.write("echo="+d.toString("hex")+"\\r\\n");process.exit(0)})']}},
   releaseExited:async(id,pid)=>{
    evidence.controls.releaseObservation='only-observed-CI-terminal-pid';emit('reap-started',{id,pid});
    await waitProcessAbsent(pid,1000)
    let port=null,releaseStage='open'
    try{
     port=pty.open(pid,100,24);releaseStage='opened'
     evidence.controls.nativeOpenPort={pid:port?.pid??null}
     await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('port closed')),1000)
      port.onExit(()=>{clearTimeout(timer);emit('native-port-exit',{});resolve()})
      port.onData(()=>{})
      port.onError(error=>{clearTimeout(timer);reject(error)})
      releaseStage='kill';port.kill()
     })
     port=null;evidence.controls.nativePortRelease='released'
    }catch(error){
     evidence.controls.nativePortRelease='unconfirmed'
     evidence.controls.nativeReleaseFailure={stage:releaseStage,name:error?.name??null,message:String(error?.message??error),code:error?.code??null}
     emit('reap-failed',evidence.controls.nativeReleaseFailure)
     try{port?.kill?.()}catch{}
     throw error
    }
   }})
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
  const seen=[],chunkRecords=[],writes=[],startedAt=Date.now()
  unsubscribe=m.subscribe(row.id,e=>{if(e.type==='output'){const bytes=Buffer.from(e.bytes);seen.push(bytes);chunkRecords.push({at:Date.now()-startedAt,bytes:bytes.length})}})
  let deadline=Date.now()+7000;while(Date.now()<deadline&&!seen.some(readyMarker))await delay(25)
  if(!seen.length)throw new Error('no native PTY output')
  const received=Buffer.concat(seen)
  evidence.controls.output={chunks:seen.length,totalBytes:received.length,truncated:received.length>4096,base64:received.subarray(0,4096).toString('base64'),chunkRecords:chunkRecords.slice(0,64)}
  if(!seen.some(readyMarker))throw new Error('native output did not reach ready before timeout; avoid sending into unresolved prompt')
  emit('ready-observed')
  for(const input of ['a','\r']){await delay(80);writes.push({at:Date.now()-startedAt,hex:Buffer.from(input).toString('hex')});m.write(row.id,Buffer.from(input))}
  deadline=Date.now()+4000;while(Date.now()<deadline&&!(expectedEcho.test(Buffer.concat(seen).toString('utf8'))&&m.getSession(row.id)?.status==='exited'))await delay(25)
  const final=Buffer.concat(seen),tail=final.toString('utf8');evidence.controls.writes=writes;evidence.controls.output={chunks:seen.length,totalBytes:final.length,truncated:final.length>4096,base64:final.subarray(0,4096).toString('base64'),chunkRecords:chunkRecords.slice(0,64)};evidence.controls.outputBytes=final.length;evidence.controls.echoCompleted=expectedEcho.test(tail);evidence.controls.exitObservation=m.getSession(row.id)?.status??null
  emit('stdin-observation',{utf8Bytes:tail.length,echoCompleted:evidence.controls.echoCompleted,exitObservation:evidence.controls.exitObservation})
  if(!expectedEcho.test(tail))throw new Error('missing exact stdin echo evidence');evidence.controls.inputAck=true
  emit('exact-input-observed')
  if(m.getSession(row.id)?.status!=='exited'){evidence.controls.cleanup='unconfirmed';throw new Error('process has not reported exit; close may legitimately refuse unconfirmed cleanup')}
  await delay(250);if(m.getSession(row.id)?.status!=='exited')throw new Error('session did not stay exited before explicit release')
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
