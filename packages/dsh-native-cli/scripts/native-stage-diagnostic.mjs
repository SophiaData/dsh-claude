// Diagnostic child for a GitHub-hosted Windows Runner only. No Desktop, tool profiles or CLI logins.
import {mkdirSync,mkdtempSync} from 'node:fs'
import path from 'node:path'
const stage=(name,detail)=>console.log('NATIVE_DIAG_STAGE '+name+' '+JSON.stringify(detail??{}))
if(process.platform!=='win32'||!process.env.GITHUB_ACTIONS||!process.env.RUNNER_TEMP)throw Error('GitHub Windows Runner only')
const root=process.env.RUNNER_TEMP
stage('child-start',{pid:process.pid,cwd:path.join(root,'native-console-probe')})
if(process.argv.includes('--create-workspace')){mkdirSync(path.join(root,'native-console-probe'),{recursive:true});mkdtempSync(path.join(root,'native-console-probe','isolated-'))}
let pty
try{pty=(await import('node-pty')).default;stage('import',Object.keys(pty).sort())}catch(error){stage('import-failed',{error:String(error?.message??error)});process.exit(1)}
setImmediate(()=>{
const finish=(name,detail)=>{stage(name,detail);process.exit(0)}
try{
 let finishWorker;const finished=new Promise(resolve=>{finishWorker=resolve}),exit=finished.then(()=>true)
 const child=pty.spawn(process.execPath,['-e','process.stdout.write("isolated-worker-ready\\r\\n");process.exit(0)'],{name:'xterm-256color',cols:80,rows:24,cwd:path.join(root,'native-console-probe'),env:process.env})
 stage('spawn-returned',{pid:child?.pid,processPid:child?.process?.pid})
 const bytes=[];child.onData(data=>{bytes.push(Buffer.from(data))})
 child.onExit(e=>{stage('worker-exit',{exitCode:e?.exitCode,signal:e?.signal});finishWorker(true)})
 Promise.race([exit,new Promise((_,reject)=>setTimeout(()=>reject(new Error('native event deadline')),5000))]).then(()=>finish('finished',{output:Buffer.concat(bytes).toString('utf8'),bytes:bytes.length}),e=>finish('failed',{error:String(e?.message??e)}))
}catch(error){finish('spawn-threw',{error:String(error?.message??error)})}
})
