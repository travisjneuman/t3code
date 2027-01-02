// Fork add-on: Idle-safe zero-touch activation of staged T3 Code server versions across
// fleet hosts (`tjn-hosts activate-idle` and `full-monty --activate-idle`).
// Never interrupts active agent runs; defers any busy host cleanly and fails closed on probe errors.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- tjn-hosts runs as plain Node without an Effect runtime.
import * as NodeCrypto from "node:crypto";

import {
  powershellArgs,
  psQuote,
  record,
  run,
  shellQuote,
  sshControlMasterArgs,
  type Host,
  type HostConfig,
} from "./remote.ts";

export interface HostActivationResult {
  readonly host: string;
  readonly os: string;
  readonly status:
    | "activated"
    | "already-active"
    | "deferred-busy"
    | "not-staged"
    | "dry-run"
    | "error";
  readonly fromVersion: string | null;
  readonly targetVersion: string | null;
  readonly activeRuns: number;
  readonly detail: string;
}

export interface ActivateIdleOptions {
  readonly expectSha: string;
  readonly dryRun?: boolean | undefined;
  readonly selectedHosts?: readonly string[] | undefined;
  readonly writeOut?: ((line: string) => void) | undefined;
}

function buildRemoteNodeArgs(host: Host, script: string): string[] {
  const b64 = Buffer.from(script, "utf8").toString("base64");
  const nodeArgv = host.node.length > 0 ? host.node : ["node"];
  const argv = [...nodeArgv, "-e", `eval(Buffer.from('${b64}','base64').toString('utf8'))`];
  let command: string;
  if (host.os === "win32") {
    const env = Object.entries(host.env)
      .map(([key, value]) => `$env:${key}=${psQuote(value)}`)
      .join("\n");
    const psScript = `${env ? `${env}\n` : ""}& ${argv.map(psQuote).join(" ")}\nexit $LASTEXITCODE`;
    command = ["powershell.exe", ...powershellArgs(psScript)].join(" ");
  } else {
    const env = Object.entries(host.env).map(([key, value]) => shellQuote(`${key}=${value}`));
    command = ["env", ...env, ...argv.map(shellQuote)].join(" ");
    if (host.loginShell) {
      command = `bash -lc ${shellQuote(command)}`;
    }
  }
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    ...sshControlMasterArgs(),
    host.ssh,
    command,
  ];
}

async function sshNode(host: Host, script: string, stdinPayload = ""): Promise<string> {
  return run("ssh", buildRemoteNodeArgs(host, script), { input: stdinPayload });
}

function buildProbeAndStageScript(): string {
  return [
    "const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto'),cp=require('child_process');",
    "const inc=JSON.parse(fs.readFileSync(0,'utf8'));",
    "const home=os.homedir();",
    "const t3Home=typeof inc.t3Home==='string'&&inc.t3Home.length>0?inc.t3Home:path.join(home,'.t3');",
    "const runtimeDir=path.join(t3Home,'runtime');",
    "const statePath=path.join(runtimeDir,'service-state.json');",
    "const dbPath=path.join(t3Home,'userdata','statev2.sqlite');",
    "const versionsDir=path.join(runtimeDir,'versions');",
    "let state={};",
    "try{state=JSON.parse(fs.readFileSync(statePath,'utf8').replace(/^\\uFEFF/,''));}catch{}",
    "const activeVersion=typeof state.activeVersion==='string'?state.activeVersion:null;",
    "let versions=[];",
    "try{versions=fs.readdirSync(versionsDir).sort();}catch{}",
    "const suffix='+'+inc.sha12;",
    "const targetVersion=versions.find(v=>v.endsWith(suffix))||null;",
    "if(!targetVersion){process.stdout.write(JSON.stringify({status:'not-staged',fromVersion:activeVersion,targetVersion:null,activeRuns:0,detail:'no staged version matching '+suffix}));process.exit(0);}",
    "if(activeVersion===targetVersion){process.stdout.write(JSON.stringify({status:'already-active',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'already active'}));process.exit(0);}",
    "// Fail CLOSED if the database exists and active-run verification cannot complete.",
    "let activeRuns=0;",
    "if(fs.existsSync(dbPath)){",
    "  let db=null;",
    "  try{",
    "    const {DatabaseSync}=require('node:sqlite');",
    "    db=new DatabaseSync(dbPath,{readOnly:true});",
    "    const row=db.prepare(\"SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_runs WHERE status IN ('preparing','queued','starting','running','waiting','pending')\").get();",
    "    if(!row||typeof row.cnt!=='number'||!Number.isFinite(row.cnt)){throw new Error('invalid active-run count result');}",
    "    activeRuns=row.cnt;",
    "  }catch(err){",
    "    const msg=err&&err.message?err.message:String(err);",
    "    process.stdout.write(JSON.stringify({status:'error',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'busy-check failed (fail-closed, not restarted): '+msg}));",
    "    process.exit(0);",
    "  }finally{",
    "    if(db){try{db.close();}catch{}}",
    "  }",
    "}",
    "if(activeRuns>0){process.stdout.write(JSON.stringify({status:'deferred-busy',fromVersion:activeVersion,targetVersion,activeRuns,detail:activeRuns+' active run(s)'}));process.exit(0);}",
    "if(inc.dryRun){process.stdout.write(JSON.stringify({status:'dry-run',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'idle; would activate '+targetVersion}));process.exit(0);}",
    "const svc=inc.service;",
    "if(!svc||typeof svc!=='object'||(svc.kind!=='task'&&svc.kind!=='systemd')){process.stdout.write(JSON.stringify({status:'error',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'missing or unsupported host.service configuration'}));process.exit(0);}",
    "if(svc.kind==='task'&&(typeof svc.name!=='string'||svc.name.length===0)){process.stdout.write(JSON.stringify({status:'error',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'missing host.service.name for Windows scheduled task'}));process.exit(0);}",
    "if(svc.kind==='systemd'&&(typeof svc.unit!=='string'||svc.unit.length===0)){process.stdout.write(JSON.stringify({status:'error',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'missing host.service.unit for systemd service'}));process.exit(0);}",
    "state.update={id:inc.updateId,fromVersion:activeVersion||'',targetVersion,dbPath,status:'pending'};",
    "const tmp=statePath+'.'+process.pid+'.'+crypto.randomBytes(2).toString('hex')+'.tmp';",
    "fs.writeFileSync(tmp,JSON.stringify(state,null,2)+'\\n','utf8');",
    "fs.renameSync(tmp,statePath);",
    "if(svc.kind==='task'){",
    "  cp.execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','Stop-ScheduledTask -TaskName $env:T3_TASK_NAME -ErrorAction SilentlyContinue; Start-Sleep 2; Start-ScheduledTask -TaskName $env:T3_TASK_NAME'],{stdio:'ignore',env:{...process.env,T3_TASK_NAME:svc.name}});",
    "}else{",
    "  try{cp.execFileSync('systemctl',['--user','reset-failed',svc.unit],{stdio:'ignore'});}catch{}",
    "  cp.execFileSync('systemctl',['--user','restart',svc.unit],{stdio:'ignore'});",
    "}",
    "process.stdout.write(JSON.stringify({status:'activated',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'restarted onto '+targetVersion}));",
  ].join("\n");
}

function buildVerifyCommittedScript(): string {
  return [
    "const fs=require('fs'),path=require('path'),os=require('os'),http=require('http');",
    "const inc=JSON.parse(fs.readFileSync(0,'utf8'));",
    "const home=os.homedir();",
    "const t3Home=typeof inc.t3Home==='string'&&inc.t3Home.length>0?inc.t3Home:path.join(home,'.t3');",
    "const statePath=path.join(t3Home,'runtime','service-state.json');",
    "const runtimeStatePath=path.join(t3Home,'userdata','server-runtime.json');",
    "function readPort(){try{const rt=JSON.parse(fs.readFileSync(runtimeStatePath,'utf8').replace(/^\\uFEFF/,''));if(typeof rt?.port==='number'&&Number.isSafeInteger(rt.port)&&rt.port>0)return rt.port;}catch{}return 3773;}",
    "function checkHttp(port){return new Promise(r=>{const req=http.request({host:'127.0.0.1',port,path:'/health',method:'GET',timeout:2500},res=>{res.resume();r(res.statusCode||0);});req.on('error',()=>r(0));req.on('timeout',()=>{req.destroy();r(0);});req.end();});}",
    "(async()=>{",
    "  for(let i=0;i<18;i++){",
    "    let st={};try{st=JSON.parse(fs.readFileSync(statePath,'utf8').replace(/^\\uFEFF/,''));}catch{}",
    "    const port=readPort();",
    "    const code=await checkHttp(port);",
    "    if(inc.updateId&&st.update?.id===inc.updateId&&(st.update.status==='failed'||st.update.status==='rolled-back')){process.stdout.write(JSON.stringify({ok:false,http:code,port,activeVersion:st.activeVersion||null,updateStatus:st.update.status}));return;}",
    "    if(code>=200&&code<500&&st.update?.status==='committed'&&(!inc.targetVersion||st.activeVersion===inc.targetVersion)){process.stdout.write(JSON.stringify({ok:true,http:code,port,activeVersion:st.activeVersion}));return;}",
    "    await new Promise(r=>setTimeout(r,1500));",
    "  }",
    "  let st={};try{st=JSON.parse(fs.readFileSync(statePath,'utf8').replace(/^\\uFEFF/,''));}catch{}",
    "  const port=readPort();",
    "  const code=await checkHttp(port);",
    "  process.stdout.write(JSON.stringify({ok:code>=200&&code<500&&st.update?.status==='committed'&&(!inc.targetVersion||st.activeVersion===inc.targetVersion),http:code,port,activeVersion:st.activeVersion||null,updateStatus:st.update?.status||null}));",
    "})();",
  ].join("\n");
}

async function activateOneHost(
  name: string,
  host: Host,
  sha12: string,
  dryRun: boolean,
): Promise<HostActivationResult> {
  try {
    const updateId = NodeCrypto.randomUUID();
    const raw = await sshNode(
      host,
      buildProbeAndStageScript(),
      JSON.stringify({
        sha12,
        dryRun,
        updateId,
        t3Home: host.t3Home,
        service: host.service,
      }),
    );
    const parsed: unknown = JSON.parse(raw.trim());
    if (!record(parsed) || typeof parsed.status !== "string") {
      throw new Error("Invalid JSON from remote activate-idle");
    }
    const base: HostActivationResult = {
      host: name,
      os: host.os,
      status: parsed.status as HostActivationResult["status"],
      fromVersion: typeof parsed.fromVersion === "string" ? parsed.fromVersion : null,
      targetVersion: typeof parsed.targetVersion === "string" ? parsed.targetVersion : null,
      activeRuns: typeof parsed.activeRuns === "number" ? parsed.activeRuns : 0,
      detail: typeof parsed.detail === "string" ? parsed.detail : "",
    };
    if (base.status !== "activated") return base;

    const verifyRaw = await sshNode(
      host,
      buildVerifyCommittedScript(),
      JSON.stringify({
        t3Home: host.t3Home,
        updateId,
        targetVersion: base.targetVersion,
      }),
    );
    const verifyParsed: unknown = JSON.parse(verifyRaw.trim());
    if (record(verifyParsed) && verifyParsed.ok === true) {
      return {
        ...base,
        detail: `HTTP ${String(verifyParsed.http)} committed (${String(verifyParsed.activeVersion ?? base.targetVersion)})`,
      };
    }
    return {
      ...base,
      status: "error",
      detail: `post-restart verify failed (port=${String(record(verifyParsed) ? verifyParsed.port : "?")}, http=${String(record(verifyParsed) ? verifyParsed.http : "?")}, status=${String(record(verifyParsed) ? verifyParsed.updateStatus : "?")})`,
    };
  } catch (error) {
    return {
      host: name,
      os: host.os,
      status: "error",
      fromVersion: null,
      targetVersion: null,
      activeRuns: 0,
      detail:
        error instanceof Error ? (error.message.split("\n")[0] ?? "ssh error") : String(error),
    };
  }
}

export async function runActivateIdleFleet(
  cfg: HostConfig,
  options: ActivateIdleOptions,
): Promise<readonly HostActivationResult[]> {
  const out = options.writeOut ?? ((line: string) => console.log(line));
  const sha12 = options.expectSha.trim().slice(0, 12);
  const dryRun = options.dryRun ?? false;
  const selectedHosts = options.selectedHosts ?? Object.keys(cfg.hosts);

  const results = await Promise.all(
    selectedHosts.map((name) => activateOneHost(name, cfg.hosts[name]!, sha12, dryRun)),
  );

  out("");
  out(`ACTIVATE IDLE HOSTS${dryRun ? " (DRY-RUN)" : ""} | TARGET SHA ${sha12}`);
  out("--------------------------------------------------------------------------------");
  out("HOST           STATUS          DETAIL");
  for (const r of results) {
    out(`${r.host.padEnd(14)} ${r.status.toUpperCase().padEnd(15)} ${r.detail}`);
  }
  out("--------------------------------------------------------------------------------");
  return results;
}
