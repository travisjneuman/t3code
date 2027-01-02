// Fork add-on: Idle-safe zero-touch activation of staged T3 Code server versions across
// fleet hosts (`tjn-hosts activate-idle` and `full-monty --activate-idle`).
// Never interrupts active agent runs; defers any busy host cleanly.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- tjn-hosts runs as plain Node without an Effect runtime.
import * as NodeCrypto from "node:crypto";

import { record, run, sshControlMasterArgs, type Host, type HostConfig } from "./remote.ts";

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

function buildRemoteNodeCommand(host: Host, script: string): string {
  const b64 = Buffer.from(script, "utf8").toString("base64");
  if (host.os === "win32") {
    return `node -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
  }
  return `PATH="$HOME/.local/share/mise/shims:/usr/local/bin:/usr/bin:$PATH" node -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
}

async function sshNode(host: Host, script: string, stdinPayload = ""): Promise<string> {
  return run(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      ...sshControlMasterArgs(),
      host.ssh,
      buildRemoteNodeCommand(host, script),
    ],
    { input: stdinPayload },
  );
}

function buildProbeAndStageScript(): string {
  return [
    "const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto'),cp=require('child_process');",
    "const inc=JSON.parse(fs.readFileSync(0,'utf8'));",
    "const home=os.homedir();",
    "const runtimeDir=path.join(home,'.t3','runtime');",
    "const statePath=path.join(runtimeDir,'service-state.json');",
    "const dbPath=path.join(home,'.t3','userdata','statev2.sqlite');",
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
    "// Check active runs in read-only SQLite via node:sqlite if available.",
    "let activeRuns=0;",
    "try{",
    "  const {DatabaseSync}=require('node:sqlite');",
    "  if(fs.existsSync(dbPath)){",
    "    const db=new DatabaseSync(dbPath,{readOnly:true});",
    "    try{",
    "      const row=db.prepare(\"SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_runs WHERE status IN ('running','queued','pending','waiting')\").get();",
    "      if(row&&typeof row.cnt==='number')activeRuns=row.cnt;",
    "    }catch{}",
    "    db.close();",
    "  }",
    "}catch{}",
    "if(activeRuns>0){process.stdout.write(JSON.stringify({status:'deferred-busy',fromVersion:activeVersion,targetVersion,activeRuns,detail:activeRuns+' active run(s)'}));process.exit(0);}",
    "if(inc.dryRun){process.stdout.write(JSON.stringify({status:'dry-run',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'idle; would activate '+targetVersion}));process.exit(0);}",
    "state.update={id:inc.updateId,fromVersion:activeVersion||'',targetVersion,dbPath,status:'pending'};",
    "const tmp=statePath+'.'+process.pid+'.'+crypto.randomBytes(2).toString('hex')+'.tmp';",
    "fs.writeFileSync(tmp,JSON.stringify(state,null,2)+'\\n','utf8');",
    "fs.renameSync(tmp,statePath);",
    "if(process.platform==='win32'){",
    "  cp.execFileSync('powershell',['-NoProfile','-Command','Stop-ScheduledTask -TaskName \"T3 Code server\" -ErrorAction SilentlyContinue; Start-Sleep 2; Start-ScheduledTask -TaskName \"T3 Code server\"'],{stdio:'ignore'});",
    "}else{",
    "  try{cp.execFileSync('systemctl',['--user','reset-failed','t3code.service'],{stdio:'ignore'});}catch{}",
    "  cp.execFileSync('systemctl',['--user','restart','t3code.service'],{stdio:'ignore'});",
    "}",
    "process.stdout.write(JSON.stringify({status:'activated',fromVersion:activeVersion,targetVersion,activeRuns:0,detail:'restarted onto '+targetVersion}));",
  ].join("\n");
}

function buildVerifyCommittedScript(): string {
  return [
    "const fs=require('fs'),path=require('path'),os=require('os'),http=require('http');",
    "const home=os.homedir();",
    "const statePath=path.join(home,'.t3','runtime','service-state.json');",
    "function checkHttp(){return new Promise(r=>{const req=http.get('http://127.0.0.1:3773/',{timeout:2500},res=>{res.resume();r(res.statusCode||0);});req.on('error',()=>r(0));req.on('timeout',()=>{req.destroy();r(0);});});}",
    "(async()=>{",
    "  for(let i=0;i<18;i++){",
    "    let st={};try{st=JSON.parse(fs.readFileSync(statePath,'utf8').replace(/^\\uFEFF/,''));}catch{}",
    "    const code=await checkHttp();",
    "    if(code>=200&&code<500&&st.update?.status==='committed'){process.stdout.write(JSON.stringify({ok:true,http:code,activeVersion:st.activeVersion}));return;}",
    "    await new Promise(r=>setTimeout(r,1500));",
    "  }",
    "  let st={};try{st=JSON.parse(fs.readFileSync(statePath,'utf8').replace(/^\\uFEFF/,''));}catch{}",
    "  const code=await checkHttp();",
    "  process.stdout.write(JSON.stringify({ok:code>=200&&code<500,http:code,activeVersion:st.activeVersion||null,updateStatus:st.update?.status||null}));",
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
    const raw = await sshNode(
      host,
      buildProbeAndStageScript(),
      JSON.stringify({ sha12, dryRun, updateId: NodeCrypto.randomUUID() }),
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

    const verifyRaw = await sshNode(host, buildVerifyCommittedScript());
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
      detail: `post-restart verify failed (http=${String(record(verifyParsed) ? verifyParsed.http : "?")}, status=${String(record(verifyParsed) ? verifyParsed.updateStatus : "?")})`,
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
