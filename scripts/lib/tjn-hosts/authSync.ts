// Fork add-on: ToS-safe Fleet Auth & Provider Parity Sync (`tjn-hosts auth-sync`,
// Full Monty `auth-sync` stage, and `doctor --post-monty` `fleet-auth-parity` gate).
//
// 3-Tier ToS Safety Contract:
//   Tier 1 (Auto-Sync, 100% ToS-clean):
//     - Pre-flight $0-validated Pi API keys (never propagates HTTP 401/403 keys)
//     - Zero-knowledge ephemeral HMAC-SHA256 drift detection (only transfers drifted/missing keys)
//     - Non-secret configs: ~/.pi/agent/models.json, ~/.pi/agent/settings.json (enabledModels +
//       telemetry-off), ~/.config/opencode/opencode.json (share=disabled, telemetry=false)
//     - Provider blocklist guard: excludes providers configured in `T3_PI_BLOCKED_PROVIDERS`
//       (or `blockedProviders` in `~/.pi/agent/settings.json` / `~/.t3/hosts.json`) from Pi sync
//   Tier 2 (Zero-Clone Per-Host OAuth Health Radar):
//     - Audits configured OAuth lanes (auto-discovered from the local host or via
//       `T3_FLEET_OAUTH_LANES`) across all configured fleet hosts
//     - NEVER clones rotating single-use refresh tokens (Codex / Pi OpenAI OAuth) to avoid
//       RFC 6819 token-family revocation or ToS/anti-abuse conflicts
//     - Emits exact 1-line per-host native re-auth guidance only for missing/expired lanes
//   Tier 3 (Verify-Only Machine-Bound CLIs):
//     - Verifies `cf` CLI and `wrangler` auth presence across configured hosts when active locally
//       (or opted in via `T3_FLEET_CHECK_CLOUDFLARE=1`), never copying OS-keyring `.enc` blobs
//
// Secret-Handling Guarantee: No secret values are ever printed, logged, placed in argv, or saved to receipts.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-fetch -- tjn-hosts runs as plain Node without an Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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

export type AuthGateStatus = "PASS" | "WARN" | "FAIL";

const REUSABLE_OAUTH_PROVIDERS = new Set(["google-ai-ultra", "xai"]);
const ROTATING_OAUTH_PROVIDERS = new Set(["openai", "openai-codex"]);
const KNOWN_OAUTH_LANES = [
  "codex",
  "antigravity",
  "pi:google-ai-ultra",
  "pi:openai",
  "pi:xai",
] as const;
const EXPIRING_SOON_MS = 24 * 60 * 60 * 1000;
const PREFLIGHT_TIMEOUT_MS = 6_000;

export interface ApiKeyValidationResult {
  readonly provider: string;
  readonly status: "ok" | "invalid" | "unverified";
  readonly httpStatus: number | null;
  readonly modelsReachable: number | null;
  readonly detail: string;
}

export interface HostOAuthLaneStatus {
  readonly lane: string;
  readonly present: boolean;
  readonly state: "ok" | "expiring" | "expired" | "missing";
  readonly expiresAt: string | null;
}

export interface HostAuthSnapshot {
  readonly host: string;
  readonly os: string;
  readonly local?: boolean;
  readonly reachable: boolean;
  readonly error: string | null;
  readonly authParseError?: string | null;
  readonly apiKeyHmacs: Readonly<Record<string, string>>;
  readonly modelsJsonSha: string | null;
  readonly enabledModelsSha: string | null;
  readonly opencodeJsonSha: string | null;
  readonly oauthLanes: readonly HostOAuthLaneStatus[];
  readonly cfAuthed: boolean;
  readonly wranglerAuthed: boolean;
}

export interface HostAuthSyncOutcome {
  readonly host: string;
  readonly reachable: boolean;
  readonly syncedApiKeys: readonly string[];
  readonly syncedConfigs: readonly string[];
  readonly syncedReusableOAuth: readonly string[];
  readonly alreadyInSync: boolean;
  readonly error: string | null;
}

export interface ReauthAction {
  readonly host: string;
  readonly target: string;
  readonly reason: string;
  readonly command: string;
}

export interface FleetAuthSyncReport {
  readonly timestamp: string;
  readonly dryRun: boolean;
  readonly status: AuthGateStatus;
  readonly validations: readonly ApiKeyValidationResult[];
  readonly blockedProviders: readonly string[];
  readonly hosts: readonly HostAuthSnapshot[];
  readonly syncOutcomes: readonly HostAuthSyncOutcome[];
  readonly reauthActions: readonly ReauthAction[];
  readonly summary: string;
}

export interface AuthSyncOptions {
  readonly dryRun?: boolean | undefined;
  readonly skipValidate?: boolean | undefined;
  readonly syncReusableOAuth?: boolean | undefined;
  readonly selectedHosts?: readonly string[] | undefined;
  readonly includeLocal?: boolean | undefined;
  readonly json?: boolean | undefined;
  readonly writeOut?: ((line: string) => void) | undefined;
}

interface PiAuthEntry {
  readonly type?: string;
  readonly key?: string;
  readonly access?: string;
  readonly refresh?: string;
  readonly expires?: number;
  readonly [key: string]: unknown;
}

interface LocalAuthBundle {
  readonly apiKeys: Readonly<Record<string, PiAuthEntry>>;
  readonly reusableOAuth: Readonly<Record<string, PiAuthEntry>>;
  readonly blockedProviders: readonly string[];
  readonly blockedProviderSet: ReadonlySet<string>;
  readonly modelsJson: Record<string, unknown> | null;
  readonly enabledModels: readonly string[] | null;
  readonly opencodeJson: Record<string, unknown> | null;
}

interface RemoteProbePayload {
  readonly nonce: string;
  readonly t3Home: string;
  readonly piOAuthKeys: readonly string[];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hmacDigest(nonce: string, value: unknown): string {
  return NodeCrypto.createHmac("sha256", nonce)
    .update(canonicalJson(value))
    .digest("hex")
    .slice(0, 16);
}

function sha256Short(value: unknown): string {
  return NodeCrypto.createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 16);
}

function safeReadJson(filePath: string): Record<string, unknown> | null {
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8").replace(/^\uFEFF/u, "");
    const parsed: unknown = JSON.parse(raw);
    return record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function getLocalHostName(cfg: HostConfig): string {
  const fromEnv = process.env.T3_FLEET_LOCAL_HOST?.trim();
  if (fromEnv) return fromEnv;
  const cfgExtras = cfg as unknown as Record<string, unknown>;
  if (typeof cfgExtras.localHostName === "string" && cfgExtras.localHostName.trim().length > 0) {
    return cfgExtras.localHostName.trim();
  }
  const host = NodeOS.hostname()
    .trim()
    .replace(/\.local$/iu, "");
  return host.length > 0 ? host : "local";
}

function resolveBlockedProviderSet(
  cfg: HostConfig,
  settingsJson: Record<string, unknown> | null,
): Set<string> {
  const envRaw = process.env.T3_PI_BLOCKED_PROVIDERS;
  if (envRaw !== undefined) {
    return new Set(parseCsvList(envRaw));
  }
  const blocked = new Set<string>();
  const cfgExtras = cfg as unknown as Record<string, unknown>;
  for (const item of parseStringArray(cfgExtras.blockedProviders)) {
    blocked.add(item);
  }
  for (const item of parseStringArray(settingsJson?.blockedProviders)) {
    blocked.add(item);
  }
  return blocked;
}

function normalizeEnabledModels(
  rawEnabled: unknown,
  blockedProviderSet: ReadonlySet<string>,
): string[] | null {
  if (!Array.isArray(rawEnabled)) return null;
  return rawEnabled
    .filter((item): item is string => typeof item === "string")
    .filter((pattern) => {
      const slash = pattern.indexOf("/");
      if (slash === -1) return true;
      return !blockedProviderSet.has(pattern.slice(0, slash));
    });
}

function readLocalAuthBundle(cfg: HostConfig): LocalAuthBundle {
  const home = NodeOS.homedir();
  const authPath = NodePath.join(home, ".pi", "agent", "auth.json");
  const modelsPath = NodePath.join(home, ".pi", "agent", "models.json");
  const settingsPath = NodePath.join(home, ".pi", "agent", "settings.json");
  const opencodePath = NodePath.join(home, ".config", "opencode", "opencode.json");

  const rawAuth = safeReadJson(authPath) ?? {};
  const settingsJson = safeReadJson(settingsPath);
  const blockedProviderSet = resolveBlockedProviderSet(cfg, settingsJson);
  const apiKeys: Record<string, PiAuthEntry> = {};
  const reusableOAuth: Record<string, PiAuthEntry> = {};
  const blockedProviders: string[] = [];

  for (const [provider, rawEntry] of Object.entries(rawAuth)) {
    if (!record(rawEntry)) continue;
    const entry = rawEntry as PiAuthEntry;
    if (blockedProviderSet.has(provider)) {
      blockedProviders.push(provider);
      continue;
    }
    if (entry.type === "api_key" && typeof entry.key === "string" && entry.key.trim().length > 0) {
      apiKeys[provider] = entry;
    } else if (
      entry.type === "oauth" &&
      REUSABLE_OAUTH_PROVIDERS.has(provider) &&
      !ROTATING_OAUTH_PROVIDERS.has(provider)
    ) {
      reusableOAuth[provider] = entry;
    }
  }

  const modelsJson = safeReadJson(modelsPath);
  const enabledModels = normalizeEnabledModels(settingsJson?.enabledModels, blockedProviderSet);
  const opencodeJson = safeReadJson(opencodePath);

  return {
    apiKeys,
    reusableOAuth,
    blockedProviders,
    blockedProviderSet,
    modelsJson,
    enabledModels,
    opencodeJson,
  };
}

/**
 * $0 read-only metadata validation for each Pi API key. Never logs URLs or key values.
 */
async function validateApiKeyReadOnly(
  provider: string,
  entry: PiAuthEntry,
): Promise<ApiKeyValidationResult> {
  const key = entry.key?.trim() ?? "";
  if (key.length === 0) {
    return {
      provider,
      status: "invalid",
      httpStatus: null,
      modelsReachable: null,
      detail: "empty key",
    };
  }

  const endpoints: Record<
    string,
    { readonly url: string; readonly mode: "bearer" | "google-header" | "openrouter" }
  > = {
    "openai-api": { url: "https://api.openai.com/v1/models", mode: "bearer" },
    openai: { url: "https://api.openai.com/v1/models", mode: "bearer" },
    google: {
      url: "https://generativelanguage.googleapis.com/v1beta/models",
      mode: "google-header",
    },
    nvidia: { url: "https://integrate.api.nvidia.com/v1/models", mode: "bearer" },
    groq: { url: "https://api.groq.com/openai/v1/models", mode: "bearer" },
    cerebras: { url: "https://api.cerebras.ai/v1/models", mode: "bearer" },
    openrouter: { url: "https://openrouter.ai/api/v1/auth/key", mode: "openrouter" },
    opencode: { url: "https://opencode.ai/inference/openai/v1/models", mode: "bearer" },
  };

  const target = endpoints[provider];
  if (!target) {
    return {
      provider,
      status: "unverified",
      httpStatus: null,
      modelsReachable: null,
      detail: "no built-in read-only probe",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PREFLIGHT_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "t3code-fleet-auth-sync/1.0",
      ...(target.mode === "google-header"
        ? { "x-goog-api-key": key }
        : { Authorization: `Bearer ${key}` }),
    };
    const resp = await fetch(target.url, { method: "GET", headers, signal: controller.signal });
    if (resp.status === 401 || resp.status === 403) {
      return {
        provider,
        status: "invalid",
        httpStatus: resp.status,
        modelsReachable: null,
        detail: `HTTP ${resp.status} rejected`,
      };
    }
    if (!resp.ok) {
      return {
        provider,
        status: "unverified",
        httpStatus: resp.status,
        modelsReachable: null,
        detail: `HTTP ${resp.status}`,
      };
    }
    let modelsReachable: number | null = null;
    let detail = `HTTP ${resp.status} ok`;
    try {
      const body: unknown = await resp.json();
      if (record(body)) {
        if (target.mode === "openrouter" && record(body.data)) {
          const free = body.data.is_free_tier === true ? "free-tier" : "paid";
          detail = `HTTP ${resp.status} ok (${free})`;
        } else if (Array.isArray(body.data)) {
          modelsReachable = body.data.length;
          detail = `HTTP ${resp.status} ok (${body.data.length} models)`;
        } else if (Array.isArray(body.models)) {
          modelsReachable = body.models.length;
          detail = `HTTP ${resp.status} ok (${body.models.length} models)`;
        }
      }
    } catch {
      // Non-JSON 200 is still valid auth.
    }
    return { provider, status: "ok", httpStatus: resp.status, modelsReachable, detail };
  } catch (error) {
    const label = error instanceof Error ? error.name : "network error";
    return {
      provider,
      status: "unverified",
      httpStatus: null,
      modelsReachable: null,
      detail: `probe ${label}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function classifyOAuthExpiry(expiresMs: number | null): HostOAuthLaneStatus["state"] {
  if (expiresMs === null) return "ok";
  const now = Date.now();
  if (expiresMs <= now) return "expired";
  if (expiresMs <= now + EXPIRING_SOON_MS) return "expiring";
  return "ok";
}

function probeLocalSnapshot(
  cfg: HostConfig,
  nonce: string,
  blockedProviderSet: ReadonlySet<string>,
): { readonly snapshot: HostAuthSnapshot; readonly piOAuthKeys: readonly string[] } {
  const home = NodeOS.homedir();
  const authPath = NodePath.join(home, ".pi", "agent", "auth.json");
  let auth: Record<string, unknown> = {};
  let authParseError: string | null = null;
  if (NodeFS.existsSync(authPath)) {
    try {
      const parsed: unknown = JSON.parse(
        NodeFS.readFileSync(authPath, "utf8").replace(/^\uFEFF/u, ""),
      );
      if (!record(parsed)) {
        authParseError = "local auth.json is not a JSON object";
      } else {
        auth = parsed;
      }
    } catch (error) {
      authParseError = `malformed local auth.json: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  const apiKeyHmacs: Record<string, string> = {};
  const extraPiOAuthKeys: string[] = [];
  for (const [provider, rawEntry] of Object.entries(auth)) {
    if (!record(rawEntry)) continue;
    const entry = rawEntry as PiAuthEntry;
    if (entry.type === "api_key" && typeof entry.key === "string" && entry.key.length > 0) {
      apiKeyHmacs[provider] = hmacDigest(nonce, entry);
    } else if (entry.type === "oauth" && !blockedProviderSet.has(provider)) {
      extraPiOAuthKeys.push(provider);
    }
  }

  const piOAuthKeys = Array.from(
    new Set([
      ...KNOWN_OAUTH_LANES.filter((lane) => lane.startsWith("pi:")).map((lane) => lane.slice(3)),
      ...extraPiOAuthKeys,
    ]),
  );

  const modelsJson = safeReadJson(NodePath.join(home, ".pi", "agent", "models.json"));
  const settingsJson = safeReadJson(NodePath.join(home, ".pi", "agent", "settings.json"));
  const enabledModels = normalizeEnabledModels(settingsJson?.enabledModels, blockedProviderSet);
  const opencodeJson = safeReadJson(NodePath.join(home, ".config", "opencode", "opencode.json"));

  const codexAuth = safeReadJson(NodePath.join(home, ".codex", "auth.json"));
  const codexPresent =
    codexAuth !== null &&
    (record(codexAuth.tokens) || typeof codexAuth.OPENAI_API_KEY === "string");

  let agyPresent = false;
  const agyBase = NodePath.join(home, ".t3", "userdata", "providers", "antigravity");
  try {
    if (NodeFS.existsSync(agyBase)) {
      for (const dir of NodeFS.readdirSync(agyBase)) {
        const acpDir = NodePath.join(agyBase, dir, "antigravity-acp");
        if (
          NodeFS.existsSync(NodePath.join(acpDir, "antigravity-oauth-token")) ||
          NodeFS.existsSync(NodePath.join(acpDir, "acp_token.json"))
        ) {
          agyPresent = true;
          break;
        }
      }
    }
  } catch {
    // ignore
  }

  const piOAuthLane = (key: string): HostOAuthLaneStatus => {
    const lane = `pi:${key}`;
    const raw = auth[key];
    if (!record(raw) || raw.type !== "oauth") {
      return { lane, present: false, state: "missing", expiresAt: null };
    }
    const exp = typeof raw.expires === "number" ? raw.expires : null;
    const hasRefresh = typeof raw.refresh === "string" && raw.refresh.length > 0;
    const state = hasRefresh ? "ok" : classifyOAuthExpiry(exp);
    return {
      lane,
      present: true,
      state,
      expiresAt: exp !== null ? new Date(exp).toISOString() : null,
    };
  };

  const oauthLanes: HostOAuthLaneStatus[] = [
    {
      lane: "codex",
      present: codexPresent,
      state: codexPresent ? "ok" : "missing",
      expiresAt: typeof codexAuth?.last_refresh === "string" ? codexAuth.last_refresh : null,
    },
    {
      lane: "antigravity",
      present: agyPresent,
      state: agyPresent ? "ok" : "missing",
      expiresAt: null,
    },
    ...piOAuthKeys.map((key) => piOAuthLane(key)),
  ];

  // Tier 3 verify-only CLI auth presence (cross-platform standard config locations)
  const cfPaths = [
    NodePath.join(home, "Library", "Preferences", "cloudflare", "config", "default.enc"),
    NodePath.join(home, "Library", "Preferences", "cloudflare", "config", "default.json"),
    NodePath.join(home, ".config", "cloudflare", "config", "default.enc"),
    NodePath.join(home, ".config", "cloudflare", "config", "default.json"),
    NodePath.join(home, "AppData", "Roaming", "xdg.config", "cloudflare", "config", "default.enc"),
    NodePath.join(home, "AppData", "Roaming", "xdg.config", "cloudflare", "config", "default.json"),
  ];
  const cfAuthed = cfPaths.some((filePath) => NodeFS.existsSync(filePath));

  const wranglerPaths = [
    NodePath.join(home, "Library", "Preferences", ".wrangler", "config", "default.enc"),
    NodePath.join(home, "Library", "Preferences", ".wrangler", "config", "default.toml"),
    NodePath.join(home, ".wrangler", "config", "default.toml"),
    NodePath.join(home, ".config", ".wrangler", "config", "default.enc"),
    NodePath.join(home, ".config", ".wrangler", "config", "default.toml"),
    NodePath.join(home, "AppData", "Roaming", "xdg.config", ".wrangler", "config", "default.enc"),
    NodePath.join(home, "AppData", "Roaming", "xdg.config", ".wrangler", "config", "default.toml"),
  ];
  let wranglerAuthed = false;
  for (const wp of wranglerPaths) {
    try {
      if (NodeFS.existsSync(wp)) {
        if (wp.endsWith(".enc")) {
          wranglerAuthed = true;
          break;
        }
        const txt = NodeFS.readFileSync(wp, "utf8");
        if (/oauth_token\s*=\s*"[^"]+"/u.test(txt) || /refresh_token\s*=\s*"[^"]+"/u.test(txt)) {
          wranglerAuthed = true;
          break;
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    snapshot: {
      host: getLocalHostName(cfg),
      // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node host CLI script
      os: NodeOS.platform(),
      local: true,
      reachable: true,
      error: null,
      authParseError,
      apiKeyHmacs,
      modelsJsonSha: modelsJson ? sha256Short(modelsJson) : null,
      enabledModelsSha: enabledModels ? sha256Short(enabledModels) : null,
      opencodeJsonSha: opencodeJson ? sha256Short(opencodeJson) : null,
      oauthLanes,
      cfAuthed,
      wranglerAuthed,
    },
    piOAuthKeys,
  };
}

function buildRemoteNodeProbeScript(): string {
  // Single-hop zero-value probe: returns only HMAC-SHA256 digests, config hashes, and booleans.
  return [
    "const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');",
    "const inc=JSON.parse(fs.readFileSync(0,'utf8'));",
    "const nonce=String(inc.nonce||'');",
    "const home=os.homedir();",
    "const t3Home=typeof inc.t3Home==='string'&&inc.t3Home.length>0?inc.t3Home:path.join(home,'.t3');",
    "const piOAuthKeys=Array.isArray(inc.piOAuthKeys)?inc.piOAuthKeys:['google-ai-ultra','openai','xai'];",
    "function canon(v){if(Array.isArray(v))return '['+v.map(canon).join(',')+']';if(v&&typeof v==='object'){return '{'+Object.entries(v).filter(([,x])=>x!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,x])=>JSON.stringify(k)+':'+canon(x)).join(',')+'}';}return JSON.stringify(v);}",
    "function hm(v){return crypto.createHmac('sha256',nonce).update(canon(v)).digest('hex').slice(0,16);}",
    "function sh(v){return crypto.createHash('sha256').update(canon(v)).digest('hex').slice(0,16);}",
    "function rj(p){try{return JSON.parse(fs.readFileSync(p,'utf8').replace(/^\\uFEFF/,''));}catch{return null;}}",
    "let auth={};let authParseError=null;",
    "const authPath=path.join(home,'.pi','agent','auth.json');",
    "if(fs.existsSync(authPath)){try{const parsed=JSON.parse(fs.readFileSync(authPath,'utf8').replace(/^\\uFEFF/,''));if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){authParseError='auth.json is not a JSON object';}else{auth=parsed;}}catch(err){authParseError='malformed auth.json: '+(err&&err.message?err.message:String(err));}}",
    "const apiKeyHmacs={};",
    "for(const [k,v] of Object.entries(auth)){if(v&&typeof v==='object'&&v.type==='api_key'&&typeof v.key==='string'&&v.key.length>0)apiKeyHmacs[k]=hm(v);}",
    "const models=rj(path.join(home,'.pi','agent','models.json'));",
    "const settings=rj(path.join(home,'.pi','agent','settings.json'));",
    "const enabled=Array.isArray(settings?.enabledModels)?settings.enabledModels.filter(x=>typeof x==='string'):null;",
    "const opencode=rj(path.join(home,'.config','opencode','opencode.json'));",
    "const codex=rj(path.join(home,'.codex','auth.json'));",
    "const codexOk=!!(codex&&((codex.tokens&&typeof codex.tokens==='object')||typeof codex.OPENAI_API_KEY==='string'));",
    "let agyOk=false;const agyBase=path.join(t3Home,'userdata','providers','antigravity');",
    "try{if(fs.existsSync(agyBase)){for(const d of fs.readdirSync(agyBase)){const a=path.join(agyBase,d,'antigravity-acp');if(fs.existsSync(path.join(a,'antigravity-oauth-token'))||fs.existsSync(path.join(a,'acp_token.json'))){agyOk=true;break;}}}}catch{}",
    "function po(k){const lane='pi:'+k;const v=auth[k];if(!v||typeof v!=='object'||v.type!=='oauth')return{lane,present:false,state:'missing',expiresAt:null};const exp=typeof v.expires==='number'?v.expires:null;const hasR=typeof v.refresh==='string'&&v.refresh.length>0;const now=Date.now();const state=hasR?'ok':(exp===null?'ok':(exp<=now?'expired':(exp<=now+86400000?'expiring':'ok')));return{lane,present:true,state,expiresAt:exp!==null?new Date(exp).toISOString():null};}",
    "const oauthLanes=[{lane:'codex',present:codexOk,state:codexOk?'ok':'missing',expiresAt:typeof codex?.last_refresh==='string'?codex.last_refresh:null},{lane:'antigravity',present:agyOk,state:agyOk?'ok':'missing',expiresAt:null},...piOAuthKeys.map(po)];",
    "const cfPaths=[path.join(home,'.config','cloudflare','config','default.enc'),path.join(home,'.config','cloudflare','config','default.json'),path.join(home,'AppData','Roaming','xdg.config','cloudflare','config','default.json'),path.join(home,'AppData','Roaming','xdg.config','cloudflare','config','default.enc'),path.join(home,'Library','Preferences','cloudflare','config','default.enc'),path.join(home,'Library','Preferences','cloudflare','config','default.json')];",
    "const cfAuthed=cfPaths.some(p=>fs.existsSync(p));",
    "const wrPaths=[path.join(home,'.config','.wrangler','config','default.enc'),path.join(home,'.config','.wrangler','config','default.toml'),path.join(home,'AppData','Roaming','xdg.config','.wrangler','config','default.toml'),path.join(home,'AppData','Roaming','xdg.config','.wrangler','config','default.enc'),path.join(home,'.wrangler','config','default.toml'),path.join(home,'Library','Preferences','.wrangler','config','default.enc'),path.join(home,'Library','Preferences','.wrangler','config','default.toml')];",
    'let wranglerAuthed=false;for(const wp of wrPaths){try{if(fs.existsSync(wp)){if(wp.endsWith(\'.enc\')){wranglerAuthed=true;break;}const t=fs.readFileSync(wp,\'utf8\');if(/oauth_token\\s*=\\s*"[^"]+"/.test(t)||/refresh_token\\s*=\\s*"[^"]+"/.test(t)){wranglerAuthed=true;break;}}}catch{}}',
    "process.stdout.write(JSON.stringify({authParseError,apiKeyHmacs,modelsJsonSha:models?sh(models):null,enabledModelsSha:enabled?sh(enabled):null,opencodeJsonSha:opencode?sh(opencode):null,oauthLanes,cfAuthed,wranglerAuthed}));",
  ].join("");
}

function buildRemoteNodeApplyScript(): string {
  // Single-hop atomic stdin receiver: merges only drifted Tier 1 keys & non-secret configs.
  // Fails closed if an existing auth.json or settings.json fails to read or parse (only ENOENT -> {}).
  return [
    "const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');",
    "const inc=JSON.parse(fs.readFileSync(0,'utf8'));",
    "const home=os.homedir();",
    "const isWin=process.platform==='win32';",
    "function wAtom(p,obj,mode){fs.mkdirSync(path.dirname(p),{recursive:true});const tmp=p+'.'+process.pid+'.'+crypto.randomBytes(2).toString('hex')+'.tmp';fs.writeFileSync(tmp,JSON.stringify(obj,null,2)+'\\n',{encoding:'utf8',mode});fs.renameSync(tmp,p);if(!isWin&&mode){try{fs.chmodSync(p,mode);}catch{}}}",
    "function rjStrict(p){let raw;try{raw=fs.readFileSync(p,'utf8');}catch(err){if(err&&err.code==='ENOENT')return {};throw new Error('Failed to read '+path.basename(p)+': '+(err&&err.message?err.message:String(err)));}let parsed;try{parsed=JSON.parse(raw.replace(/^\\uFEFF/,''));}catch(err){throw new Error('Refusing to overwrite malformed '+path.basename(p)+': '+(err&&err.message?err.message:String(err)));}if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){throw new Error('Refusing to overwrite non-object '+path.basename(p));}return parsed;}",
    "const authUpdates=inc.authUpdates||{};",
    "if(Object.keys(authUpdates).length>0){const ap=path.join(home,'.pi','agent','auth.json');const cur=rjStrict(ap);for(const [k,v] of Object.entries(authUpdates))cur[k]=v;wAtom(ap,cur,0o600);}",
    "if(inc.modelsJson){wAtom(path.join(home,'.pi','agent','models.json'),inc.modelsJson,0o644);}",
    "if(Array.isArray(inc.enabledModels)){const sp=path.join(home,'.pi','agent','settings.json');const s=rjStrict(sp);s.enabledModels=inc.enabledModels;s.enableInstallTelemetry=false;s.enableAnalytics=false;wAtom(sp,s,0o644);}",
    "if(inc.opencodeJson){wAtom(path.join(home,'.config','opencode','opencode.json'),inc.opencodeJson,0o644);}",
    "process.stdout.write(JSON.stringify({ok:true}));",
  ].join("");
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

async function sshRunWithStdin(host: Host, script: string, stdinPayload: string): Promise<string> {
  return run("ssh", buildRemoteNodeArgs(host, script), { input: stdinPayload });
}

async function probeRemoteAuthSnapshot(
  name: string,
  host: Host,
  probePayload: RemoteProbePayload,
): Promise<HostAuthSnapshot> {
  try {
    const raw = await sshRunWithStdin(
      host,
      buildRemoteNodeProbeScript(),
      JSON.stringify(probePayload),
    );
    const parsed: unknown = JSON.parse(raw.trim());
    if (!record(parsed)) {
      throw new Error("Invalid JSON from remote auth probe");
    }
    return {
      host: name,
      os: host.os,
      local: false,
      reachable: true,
      error: null,
      authParseError: typeof parsed.authParseError === "string" ? parsed.authParseError : null,
      apiKeyHmacs: record(parsed.apiKeyHmacs) ? (parsed.apiKeyHmacs as Record<string, string>) : {},
      modelsJsonSha: typeof parsed.modelsJsonSha === "string" ? parsed.modelsJsonSha : null,
      enabledModelsSha:
        typeof parsed.enabledModelsSha === "string" ? parsed.enabledModelsSha : null,
      opencodeJsonSha: typeof parsed.opencodeJsonSha === "string" ? parsed.opencodeJsonSha : null,
      oauthLanes: Array.isArray(parsed.oauthLanes)
        ? (parsed.oauthLanes as HostOAuthLaneStatus[])
        : [],
      cfAuthed: parsed.cfAuthed === true,
      wranglerAuthed: parsed.wranglerAuthed === true,
    };
  } catch (error) {
    return {
      host: name,
      os: host.os,
      local: false,
      reachable: false,
      error: error instanceof Error ? (error.message.split("\n")[0] ?? "ssh error") : String(error),
      authParseError: null,
      apiKeyHmacs: {},
      modelsJsonSha: null,
      enabledModelsSha: null,
      opencodeJsonSha: null,
      oauthLanes: [],
      cfAuthed: false,
      wranglerAuthed: false,
    };
  }
}

async function applyRemoteAuthPayload(host: Host, payload: Record<string, unknown>): Promise<void> {
  await sshRunWithStdin(host, buildRemoteNodeApplyScript(), JSON.stringify(payload));
}

function buildReauthCommand(host: Host | null, target: string): string {
  const sshPrefix = host ? `ssh ${host.ssh} ` : "";
  if (target === "codex") {
    return host ? `${sshPrefix}'codex login --device-auth'` : "codex login --device-auth";
  }
  if (target === "antigravity") {
    return host ? `${sshPrefix}'agy auth login'` : "agy auth login";
  }
  if (target === "cf") {
    return host ? `${sshPrefix}'cf auth login --no-browser'` : "cf auth login";
  }
  if (target === "wrangler") {
    return host
      ? `ssh -S none -L 8976:localhost:8976 ${host.ssh} 'wrangler login --browser=false'`
      : "wrangler login";
  }
  if (target.startsWith("pi:")) {
    const prov = target.slice(3);
    return host ? `${sshPrefix}'pi' # then /login -> ${prov}` : `pi # then /login -> ${prov}`;
  }
  return host ? `${sshPrefix}'pi' # check auth for ${target}` : `pi # check auth for ${target}`;
}

function resolveCheckedLanes(
  cfg: HostConfig,
  localSnap: HostAuthSnapshot,
): {
  readonly oauthLanes: readonly string[];
  readonly checkCf: boolean;
  readonly checkWrangler: boolean;
} {
  const cfgExtras = cfg as unknown as Record<string, unknown>;
  const envLanesRaw = process.env.T3_FLEET_OAUTH_LANES;
  let oauthLanes: string[];
  if (envLanesRaw !== undefined) {
    oauthLanes = parseCsvList(envLanesRaw);
  } else if (Array.isArray(cfgExtras.oauthLanes)) {
    oauthLanes = parseStringArray(cfgExtras.oauthLanes);
  } else {
    oauthLanes = localSnap.oauthLanes.filter((lane) => lane.present).map((lane) => lane.lane);
  }

  const cfEnv = process.env.T3_FLEET_CHECK_CLOUDFLARE?.trim().toLowerCase();
  const explicitCf =
    cfEnv === "1" || cfEnv === "true"
      ? true
      : cfEnv === "0" || cfEnv === "false"
        ? false
        : typeof cfgExtras.checkCloudflare === "boolean"
          ? cfgExtras.checkCloudflare
          : null;

  return {
    oauthLanes,
    checkCf: explicitCf !== null ? explicitCf : localSnap.cfAuthed,
    checkWrangler: explicitCf !== null ? explicitCf : localSnap.wranglerAuthed,
  };
}

function collectReauthActions(
  snapshots: readonly HostAuthSnapshot[],
  hostsByName: Readonly<Record<string, Host>>,
  checkedOAuthLaneSet: ReadonlySet<string>,
  checkCf: boolean,
  checkWrangler: boolean,
): ReauthAction[] {
  const actions: ReauthAction[] = [];
  for (const snap of snapshots) {
    if (!snap.reachable) continue;
    const hostCfg = snap.local ? null : (hostsByName[snap.host] ?? null);
    for (const lane of snap.oauthLanes) {
      if (!checkedOAuthLaneSet.has(lane.lane)) continue;
      if (lane.state === "missing" || lane.state === "expired") {
        actions.push({
          host: snap.host,
          target: lane.lane,
          reason: lane.state,
          command: buildReauthCommand(hostCfg, lane.lane),
        });
      }
    }
    if (checkCf && !snap.cfAuthed) {
      actions.push({
        host: snap.host,
        target: "cf",
        reason: "missing",
        command: buildReauthCommand(hostCfg, "cf"),
      });
    }
    if (checkWrangler && !snap.wranglerAuthed) {
      actions.push({
        host: snap.host,
        target: "wrangler",
        reason: "missing",
        command: buildReauthCommand(hostCfg, "wrangler"),
      });
    }
  }
  return actions;
}

export async function runFleetAuthSync(
  cfg: HostConfig,
  options: AuthSyncOptions = {},
): Promise<FleetAuthSyncReport> {
  const out = options.writeOut ?? ((line: string) => console.log(line));
  const dryRun = options.dryRun ?? false;
  const skipValidate = options.skipValidate ?? false;
  const syncReusableOAuth = options.syncReusableOAuth ?? false;
  const includeLocal = options.includeLocal ?? true;
  const selectedHosts = options.selectedHosts ?? Object.keys(cfg.hosts);
  const nonce = NodeCrypto.randomBytes(32).toString("hex");
  const bundle = readLocalAuthBundle(cfg);
  const { snapshot: localSnap, piOAuthKeys } = probeLocalSnapshot(
    cfg,
    nonce,
    bundle.blockedProviderSet,
  );
  const {
    oauthLanes: checkedOAuthLanes,
    checkCf,
    checkWrangler,
  } = resolveCheckedLanes(cfg, localSnap);
  const checkedOAuthLaneSet = new Set(checkedOAuthLanes);
  const remotePiOAuthKeys = Array.from(
    new Set([
      ...piOAuthKeys,
      ...checkedOAuthLanes.filter((lane) => lane.startsWith("pi:")).map((lane) => lane.slice(3)),
    ]),
  );

  // Step 1: Pre-flight $0 read-only validation of local API keys (concurrent with remote probes).
  const apiEntries = Object.entries(bundle.apiKeys).sort(([a], [b]) => a.localeCompare(b));
  const [validations, remoteSnaps] = await Promise.all([
    skipValidate
      ? Promise.resolve<ApiKeyValidationResult[]>(
          apiEntries.map(([provider]) => ({
            provider,
            status: "unverified" as const,
            httpStatus: null,
            modelsReachable: null,
            detail: "skipped (--skip-validate)",
          })),
        )
      : Promise.all(apiEntries.map(([provider, entry]) => validateApiKeyReadOnly(provider, entry))),
    Promise.all(
      selectedHosts.map((name) => {
        const host = cfg.hosts[name]!;
        return probeRemoteAuthSnapshot(name, host, {
          nonce,
          t3Home: host.t3Home,
          piOAuthKeys: remotePiOAuthKeys,
        });
      }),
    ),
  ]);

  const invalidApiProviders = new Set(
    validations.filter((v) => v.status === "invalid").map((v) => v.provider),
  );
  const syncableApiKeys: Record<string, PiAuthEntry> = {};
  const expectedApiHmacs: Record<string, string> = {};
  for (const [provider, entry] of apiEntries) {
    if (invalidApiProviders.has(provider)) continue;
    syncableApiKeys[provider] = entry;
    expectedApiHmacs[provider] = hmacDigest(nonce, entry);
  }

  const expectedModelsSha = bundle.modelsJson ? sha256Short(bundle.modelsJson) : null;
  const expectedEnabledSha = bundle.enabledModels ? sha256Short(bundle.enabledModels) : null;
  const expectedOpencodeSha = bundle.opencodeJson ? sha256Short(bundle.opencodeJson) : null;

  // Step 2: Push ONLY drifted/missing Tier 1 items to each reachable peer concurrently.
  const syncOutcomes = await Promise.all(
    remoteSnaps.map(async (snap): Promise<HostAuthSyncOutcome> => {
      if (!snap.reachable) {
        return {
          host: snap.host,
          reachable: false,
          syncedApiKeys: [],
          syncedConfigs: [],
          syncedReusableOAuth: [],
          alreadyInSync: false,
          error: snap.error,
        };
      }
      if (snap.authParseError) {
        return {
          host: snap.host,
          reachable: true,
          syncedApiKeys: [],
          syncedConfigs: [],
          syncedReusableOAuth: [],
          alreadyInSync: false,
          error: snap.authParseError,
        };
      }

      const authUpdates: Record<string, PiAuthEntry> = {};
      const syncedApiKeys: string[] = [];
      const syncedConfigs: string[] = [];
      const syncedReusableOAuth: string[] = [];

      for (const [provider, entry] of Object.entries(syncableApiKeys)) {
        if (snap.apiKeyHmacs[provider] !== expectedApiHmacs[provider]) {
          authUpdates[provider] = entry;
          syncedApiKeys.push(provider);
        }
      }

      // Optional explicit-opt-in reusable OAuth bootstrap (NEVER enabled during Full Monty!).
      if (syncReusableOAuth) {
        for (const [provider, entry] of Object.entries(bundle.reusableOAuth)) {
          const lane = snap.oauthLanes.find((item) => item.lane === `pi:${provider}`);
          if (!lane || !lane.present || lane.state === "expired") {
            authUpdates[provider] = entry;
            syncedReusableOAuth.push(provider);
          }
        }
      }

      const payload: Record<string, unknown> = {};
      if (Object.keys(authUpdates).length > 0) {
        payload.authUpdates = authUpdates;
      }
      if (expectedModelsSha !== null && snap.modelsJsonSha !== expectedModelsSha) {
        payload.modelsJson = bundle.modelsJson;
        syncedConfigs.push("pi/models.json");
      }
      if (expectedEnabledSha !== null && snap.enabledModelsSha !== expectedEnabledSha) {
        payload.enabledModels = bundle.enabledModels;
        syncedConfigs.push("pi/enabledModels");
      }
      if (expectedOpencodeSha !== null && snap.opencodeJsonSha !== expectedOpencodeSha) {
        payload.opencodeJson = bundle.opencodeJson;
        syncedConfigs.push("opencode.json");
      }

      const alreadyInSync =
        syncedApiKeys.length === 0 &&
        syncedConfigs.length === 0 &&
        syncedReusableOAuth.length === 0;

      if (alreadyInSync || dryRun) {
        return {
          host: snap.host,
          reachable: true,
          syncedApiKeys,
          syncedConfigs,
          syncedReusableOAuth,
          alreadyInSync,
          error: null,
        };
      }

      try {
        await applyRemoteAuthPayload(cfg.hosts[snap.host]!, payload);
        return {
          host: snap.host,
          reachable: true,
          syncedApiKeys,
          syncedConfigs,
          syncedReusableOAuth,
          alreadyInSync: false,
          error: null,
        };
      } catch (error) {
        return {
          host: snap.host,
          reachable: true,
          syncedApiKeys,
          syncedConfigs,
          syncedReusableOAuth,
          alreadyInSync: false,
          error:
            error instanceof Error
              ? (error.message.split("\n")[0] ?? "apply error")
              : String(error),
        };
      }
    }),
  );

  // Refresh snapshots for hosts that received updates so post-sync state is verified on disk.
  const effectiveRemoteSnaps = dryRun
    ? remoteSnaps
    : await Promise.all(
        remoteSnaps.map(async (snap, idx) => {
          const outcome = syncOutcomes[idx]!;
          if (!outcome.reachable || outcome.alreadyInSync || outcome.error !== null) {
            return snap;
          }
          const host = cfg.hosts[snap.host]!;
          return probeRemoteAuthSnapshot(snap.host, host, {
            nonce,
            t3Home: host.t3Home,
            piOAuthKeys: remotePiOAuthKeys,
          });
        }),
      );

  const allSnapshots: HostAuthSnapshot[] = includeLocal
    ? [localSnap, ...effectiveRemoteSnaps]
    : effectiveRemoteSnaps;
  const reauthActions = collectReauthActions(
    allSnapshots,
    cfg.hosts,
    checkedOAuthLaneSet,
    checkCf,
    checkWrangler,
  );

  const reachableSnapshots = allSnapshots.filter((s) => s.reachable);
  const reachableCount = reachableSnapshots.length;
  const unreachableRemotes = effectiveRemoteSnaps.filter((s) => !s.reachable);
  const validApiCount = validations.filter((v) => v.status === "ok").length;
  const totalApiCount = validations.length;
  const applyErrors = syncOutcomes.filter((o) => o.reachable && o.error !== null);
  const parseErrors = allSnapshots.filter(
    (s) => s.reachable && typeof s.authParseError === "string" && s.authParseError.length > 0,
  );
  const expiredOAuthActions = reauthActions.filter((action) => action.reason === "expired");
  const totalOAuthPresent = reachableSnapshots.reduce(
    (sum, s) =>
      sum +
      s.oauthLanes.filter(
        (l) => checkedOAuthLaneSet.has(l.lane) && l.present && l.state !== "expired",
      ).length,
    0,
  );
  const totalOAuthSlots = reachableCount * checkedOAuthLanes.length;
  const cfOkCount = reachableSnapshots.filter((s) => s.cfAuthed).length;
  const wranglerOkCount = reachableSnapshots.filter((s) => s.wranglerAuthed).length;
  const syncedTotalKeys = syncOutcomes.reduce((sum, o) => sum + o.syncedApiKeys.length, 0);
  const syncedTotalCfgs = syncOutcomes.reduce((sum, o) => sum + o.syncedConfigs.length, 0);

  let status: AuthGateStatus = "PASS";
  if (
    invalidApiProviders.size > 0 ||
    reachableCount < allSnapshots.length ||
    reauthActions.length > 0 ||
    bundle.blockedProviders.length > 0 ||
    (dryRun && (syncedTotalKeys > 0 || syncedTotalCfgs > 0))
  ) {
    status = "WARN";
  }
  if (
    applyErrors.length > 0 ||
    parseErrors.length > 0 ||
    reachableCount === 0 ||
    (!dryRun && unreachableRemotes.length > 0) ||
    expiredOAuthActions.length > 0
  ) {
    status = "FAIL";
  }

  const summaryParts: string[] = [
    skipValidate
      ? `api_keys=${totalApiCount} (${reachableCount}/${allSnapshots.length} hosts)`
      : `api_keys=${validApiCount}/${totalApiCount} valid`,
    syncedTotalKeys > 0 || syncedTotalCfgs > 0
      ? dryRun
        ? `would_sync=${syncedTotalKeys}k/${syncedTotalCfgs}cfg`
        : `synced=${syncedTotalKeys}k/${syncedTotalCfgs}cfg`
      : `parity=${reachableCount}/${allSnapshots.length}`,
  ];
  if (checkedOAuthLanes.length > 0) {
    summaryParts.push(`oauth=${totalOAuthPresent}/${totalOAuthSlots}`);
  }
  if (checkCf) {
    summaryParts.push(`cf=${cfOkCount}/${reachableCount}`);
  }
  if (checkWrangler) {
    summaryParts.push(`wrangler=${wranglerOkCount}/${reachableCount}`);
  }
  if (invalidApiProviders.size > 0) {
    summaryParts.push(`INVALID_KEYS=[${[...invalidApiProviders].join(",")}]`);
  }
  if (applyErrors.length > 0) {
    summaryParts.push(`SYNC_ERR=[${applyErrors.map((e) => e.host).join(",")}]`);
  }
  if (parseErrors.length > 0) {
    summaryParts.push(`PARSE_ERR=[${parseErrors.map((e) => e.host).join(",")}]`);
  }
  if (expiredOAuthActions.length > 0) {
    summaryParts.push(
      `EXPIRED_OAUTH=[${expiredOAuthActions.map((a) => `${a.host}:${a.target}`).join(",")}]`,
    );
  }

  const report: FleetAuthSyncReport = {
    timestamp: new Date().toISOString(),
    dryRun,
    status,
    validations,
    blockedProviders: bundle.blockedProviders,
    hosts: allSnapshots,
    syncOutcomes,
    reauthActions,
    summary: summaryParts.join("; "),
  };

  if (options.json) {
    out(JSON.stringify(report, null, 2));
    return report;
  }

  const oauthHeader =
    checkedOAuthLanes.length > 0 ? `OAUTH (${checkedOAuthLanes.length} LANES)` : "OAUTH (NONE)";
  out("");
  out(
    `FLEET AUTH SYNC${dryRun ? " (DRY-RUN)" : ""} (${report.timestamp}) | STATUS: ${report.status}`,
  );
  out("--------------------------------------------------------------------------------");
  out("TIER 1: API KEYS ($0 PRE-FLIGHT VALIDATION -> ZERO-KNOWLEDGE HMAC SYNC)");
  for (const v of validations) {
    const tag = v.status.toUpperCase().padEnd(10);
    out(`  ${v.provider.padEnd(16)} ${tag} ${v.detail}`);
  }
  if (bundle.blockedProviders.length > 0) {
    out(`  [Blocked Providers] Excluded from Pi sync: ${bundle.blockedProviders.join(", ")}`);
  }
  out("--------------------------------------------------------------------------------");
  out(`HOST           API-SYNC                  ${oauthHeader.padEnd(16)} CF    WRANGLER`);
  for (const snap of allSnapshots) {
    if (!snap.reachable) {
      out(`${snap.host.padEnd(14)} OFFLINE (${snap.error ?? "unreachable"})`);
      continue;
    }
    const outcome = syncOutcomes.find((o) => o.host === snap.host);
    const syncText = snap.local
      ? snap.authParseError
        ? `ERR (${snap.authParseError})`
        : "source (canonical)"
      : outcome?.error
        ? `ERR (${outcome.error})`
        : outcome?.alreadyInSync
          ? "in-sync (0 drifted)"
          : `${dryRun ? "would sync" : "synced"} ${outcome?.syncedApiKeys.length ?? 0}k/${outcome?.syncedConfigs.length ?? 0}cfg`;
    const oauthOk = snap.oauthLanes.filter(
      (l) => checkedOAuthLaneSet.has(l.lane) && l.present && l.state !== "expired",
    ).length;
    const oauthCell = checkedOAuthLanes.length > 0 ? `${oauthOk}/${checkedOAuthLanes.length}` : "-";
    const cfCell = checkCf ? (snap.cfAuthed ? "ok" : "MISS") : "-";
    const wranglerCell = checkWrangler ? (snap.wranglerAuthed ? "ok" : "MISS") : "-";
    out(
      `${snap.host.padEnd(14)} ${syncText.padEnd(25)} ${oauthCell.padEnd(16)} ${cfCell.padEnd(5)} ${wranglerCell}`,
    );
  }
  if (reauthActions.length > 0) {
    out("--------------------------------------------------------------------------------");
    out("TIER 2/3 NATIVE PER-HOST RE-AUTH GUIDANCE (ZERO OAUTH CLONING):");
    for (const action of reauthActions) {
      out(`  [${action.host}] ${action.target} (${action.reason}): ${action.command}`);
    }
  }
  out("--------------------------------------------------------------------------------");
  return report;
}

/**
 * Fast read-only parity gate for `doctor --post-monty` (runs concurrently with host probes).
 */
export async function checkFleetAuthParity(
  cfg: HostConfig,
  selectedHosts: readonly string[],
  includeLocal: boolean,
): Promise<{
  readonly status: AuthGateStatus;
  readonly summary: string;
  readonly report: FleetAuthSyncReport;
}> {
  const report = await runFleetAuthSync(cfg, {
    dryRun: true,
    skipValidate: true,
    selectedHosts,
    includeLocal,
    writeOut: () => undefined,
  });
  return { status: report.status, summary: report.summary, report };
}
