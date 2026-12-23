import {execFile,execFileSync} from 'node:child_process'
import {accessSync,constants,statSync,existsSync} from 'node:fs'
import {extname,join} from 'node:path'
export type PresetId='claude'|'codex'|'agy'
export interface Preset{name:string;command:string;configKey:string;args:readonly string[];resumeFlag:string;continueFlag?:string;versionArgs:readonly string[];install:string}
export interface LaunchConfig{claudePath?:string;codexPath?:string;agyPath?:string;probes?:Partial<Record<PresetId,string>>;env?:NodeJS.ProcessEnv;presetOverride?:Partial<Record<PresetId,Preset>>}
export interface ArgsRequest{resume?:string;continue?:boolean;mcpConfig?:string}
export interface Probe{preset:PresetId;executable?:string;version?:string;status:'ok'|'missing'|'broken';message?:string}
/** Read config/env/argument arrays literally; no shell templates or SDK bridges. */
export function presets(cfg:LaunchConfig={},env:NodeJS.ProcessEnv=process.env):Record<PresetId,Preset>{
 const fixed:LaunchConfig={...cfg,presetOverride:cfg.presetOverride};return{
  claude:{name:'Claude',configKey:'claudePath',command:cfg.presetOverride?.claude?.command??cfg.probes?.claude??cfg.claudePath??env.DSH_CLAUDE_PATH??'claude',args:[...(cfg.presetOverride?.claude?.args??[])],resumeFlag:'--resume',continueFlag:'--continue',versionArgs:['--version'],install:'在启动选项中设置 claudePath。'},
  codex:{name:'Codex',configKey:'codexPath',command:cfg.presetOverride?.codex?.command??cfg.probes?.codex??cfg.codexPath??env.DSH_CODEX_PATH??'codex',args:[...(cfg.presetOverride?.codex?.args??[])],resumeFlag:'resume',versionArgs:['--version'],install:'在启动选项中设置 codexPath。'},
  agy:{name:'Agy',configKey:'agyPath',command:cfg.presetOverride?.agy?.command??cfg.probes?.agy??cfg.agyPath??env.DSH_AGY_PATH??'agy',args:[...(cfg.presetOverride?.agy?.args??[])],resumeFlag:'--continue',versionArgs:['--version'],install:'在启动选项中设置 agyPath。'},
 }
}
/** Pass the CLI environment, but not the host's Node-JS execution switch. */
export function inheritedEnv(source:NodeJS.ProcessEnv=process.env,override:NodeJS.ProcessEnv={},platform=process.platform):Record<string,string>{
 const merged={...source,...override},result:Record<string,string>={}
 if(platform!=='win32'){for(const entry of Object.entries(merged)){if(entry[1]!==undefined&&!/^ELECTRON_RUN_AS_NODE$/i.test(entry[0]))result[entry[0]]=entry[1]}return result}
 // Windows looks up environment names case-insensitively. A plain object
 // spread would retain both `Path` and `PATH`; resolveExecutable takes the
 // first, silently defeating an explicit override. Apply source then override
 // with one canonical key per name so probing and the PTY get the same value.
 const keys=new Map<string,string>()
 const put=(key:string,value:string|undefined)=>{
   const lower=key.toLowerCase(),previous=keys.get(lower)
   if(previous!==undefined){delete result[previous];keys.delete(lower)}
   if(value===undefined||lower==='electron_run_as_node')return
   result[key]=value;keys.set(lower,key)
 }
 for(const entry of Object.entries(source))put(entry[0],entry[1])
 for(const entry of Object.entries(override))put(entry[0],entry[1])
 return result
}
/** Resolve a real file. On Windows PATH launch requires an EXE/CMD/BAT,
 * not a PowerShell script whose interpreter cannot be spawned as the CLI. */
export function resolveExecutable(command:string,env:Record<string,string|undefined>=process.env,platform=process.platform,exists=existsSync):string|undefined{
 if(!command.trim()||/[\r\n\0]/.test(command)||/^[a-z][a-z0-9.+_-]+:\/\//i.test(command))return undefined
 const ext=extname(command).toLowerCase(),windows=platform==='win32'
 if(windows&&(ext==='.ps1'||ext==='.mjs'||ext==='.js'))return undefined
 // npm also installs an extensionless POSIX shell shim next to .cmd on
 // Windows. CreateProcess cannot execute that shim (ERROR_BAD_EXE_FORMAT).
 // Only native Windows executable forms are candidates for a bare name.
 const names=windows&&!ext?[command+'.exe',command+'.cmd',command+'.bat']:[command]
 const file=(p:string)=>{try{if(!statSync(p).isFile())return false;if(!windows)accessSync(p,constants.X_OK)}catch{return false}return exists(p)}
 if(command.includes('/')||command.includes('\\'))return names.find(file)
 const key=Object.keys(env).find(k=>k.toLowerCase()==='path'),path=(key?env[key]:'')||''
 for(const dir of path.split(windows?';':':')){if(!dir)continue;for(const name of names){const p=join(dir.replace(/^"(.*)"$/,'$1'),name);if(file(p))return p}}
 return undefined
}
/** Windows batch shim arguments remain literal CMD arguments, not an SDK or pipe fallback. */
export function invocation(executable:string,args:readonly string[],platform=process.platform):{file:string;args:string[];verbatim?:boolean;rawCommandLine?:string}{
 const ext=extname(executable).toLowerCase()
 if(platform==='win32'&&(ext==='.cmd'||ext==='.bat')){
   const quoted=(s:string)=>{
    // cmd.exe expands %VAR% even inside quotes; embedded quotes and trailing
    // backslashes cannot be made literal in this quoted batch command form.
    if(/[\r\n\0%!"]|\\$/.test(s))throw new Error('Windows批处理参数无法按字面传递，请仅配置安全的路径和参数')
    return '"'+s+'"'
   }
   if(/[\r\n\0%!"]/.test(executable))throw new Error('Windows批处理入口路径无法按字面传递')
   const inner=quoted(executable)+(args.length?' '+args.map(quoted).join(' '):'')
   return {file:process.env.ComSpec||'cmd.exe',args:['/d','/v:off','/s','/c','"'+inner+'"'],verbatim:false,
    // node-pty's Windows argv encoder adds MSVC backslash escapes around the
    // /c payload, which cmd.exe does not parse. Its fork API accepts one raw
    // command-line string, so the ConPTY adapter passes this exact remainder
    // after cmd.exe. Keep args above for callers that use verbatim CreateProcess.
    rawCommandLine:'/d /v:off /s /c "'+inner+'"'}
 }
 return {file:executable,args:[...args]}
}
export function launchArgs(preset:Preset,cfg:LaunchConfig,request:Pick<ArgsRequest,'resume'|'continue'>={}):string[]{
 const args=[...preset.args];if(request.resume)args.push(preset.resumeFlag,request.resume);if(request.continue&&preset.continueFlag)args.push(preset.continueFlag);return args
}
/** Native documented binary check only; never starts a model request. */
export function probeExecutable(preset:Preset,executable:string,timeoutMs:number,env:Record<string,string|undefined>):Promise<string>{
 const argv=invocation(executable,preset.versionArgs)
 return new Promise((resolve,reject)=>{
  let settled=false
  const finish=(err:Error|null,out='')=>{if(settled)return;settled=true;clearTimeout(timer);if(err){child?.kill();reject(err)}else resolve(out.trim().slice(0,240))}
  const child=execFile(argv.file,argv.args,{cwd:process.cwd(),env,timeout:timeoutMs,windowsHide:true,windowsVerbatimArguments:argv.verbatim,maxBuffer:32768},(error,stdout)=>{if(error)finish(new Error(`版本探测失败：${error.message}`));else finish(null,stdout)})
  const timer=setTimeout(()=>finish(new Error(`版本探测超时（${timeoutMs} ms）`)),Math.min(timeoutMs,65535))
 })
}
export async function probePreset(id:PresetId,cfg:LaunchConfig,env:Record<string,string|undefined>,timeoutMs=3000):Promise<Probe>{
 const p=presets(cfg,env)[id],executable=resolveExecutable(p.command,env)
 if(!executable)return{preset:id,status:'missing',message:`未找到 ${p.name}。${p.install}`}
 try{return{preset:id,executable,status:'ok',version:await probeExecutable(p,executable,timeoutMs,inheritedEnv(env))}}catch(e){return{preset:id,executable,status:'broken',message:String((e as Error).message??e)}}
}
