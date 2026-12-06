import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLI_ENTRY } from './channels/popup.mjs';
import { normalizeAgentAlias } from './adapters/index.mjs';
import { getDataDir } from './config.mjs';
import { isEgoLiteWatcherRunning } from './watchers/ego-lite-watcher.mjs';

const HOOK_MARKER = 'agent-notices';
const EGO_LAUNCHD_LABEL = 'com.agent-notices.ego-lite-watcher';
const ALL_AGENTS = ['antigravity', 'claude', 'codex', 'cursor', 'tern', 'ego-lite'];

function quoteArg(p) {
  return `"${String(p).replace(/"/g, '\\"')}"`;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolveStableNodePath(explicitNodePath = null) {
  if (explicitNodePath && !String(explicitNodePath).includes('/Cellar/node/')) {
    return explicitNodePath;
  }
  const exec = explicitNodePath || process.execPath;
  if (exec.includes('/Cellar/node/')) {
    for (const stable of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
      if (fs.existsSync(stable)) return stable;
    }
  }
  return exec;
}

function buildHookCommand(agent, extraArgs = '', { nodePath = null, cliPath = CLI_ENTRY } = {}) {
  const resolvedNode = resolveStableNodePath(nodePath);
  const suffix = extraArgs ? ` ${extraArgs}` : '';
  return `${quoteArg(resolvedNode)} ${quoteArg(cliPath)} hook ${agent}${suffix}`;
}

function backupFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const bakPath = `${filePath}.agent-notices.bak`;
  if (!fs.existsSync(bakPath)) {
    fs.copyFileSync(filePath, bakPath);
  }
  return bakPath;
}

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return structuredClone(fallback);
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return structuredClone(fallback);
  return JSON.parse(raw);
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function writeTextAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function resolveTernBin(homeDir = os.homedir()) {
  const candidates = [
    path.join(homeDir, '.local', 'bin', 'tern'),
    '/Applications/Tern.app/Contents/MacOS/tern',
    '/usr/local/bin/tern',
    '/opt/homebrew/bin/tern',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'tern';
}

export function getAgentPaths(homeDir = os.homedir()) {
  const isMac = process.platform === 'darwin';
  const ternDataDir = isMac
    ? path.join(homeDir, 'Library', 'Application Support', 'Tern')
    : path.join(homeDir, '.config', 'tern');
  const ternPluginDir = path.join(ternDataDir, 'plugins', HOOK_MARKER);

  const egoLaunchAgentPath = isMac
    ? path.join(homeDir, 'Library', 'LaunchAgents', `${EGO_LAUNCHD_LABEL}.plist`)
    : path.join(homeDir, '.config', 'agent-notices', 'ego-lite-watcher.json');

  return {
    antigravity: {
      name: 'Antigravity 2.0 / agy_cli',
      detectDir: path.join(homeDir, '.gemini'),
      appDir: path.join(homeDir, '.gemini', 'antigravity'),
      cliDir: path.join(homeDir, '.gemini', 'antigravity-cli'),
      configPath: path.join(homeDir, '.gemini', 'config', 'hooks.json'),
    },
    claude: {
      name: 'Claude Code',
      detectDir: path.join(homeDir, '.claude'),
      configPath: path.join(homeDir, '.claude', 'settings.json'),
    },
    codex: {
      name: 'Codex CLI',
      detectDir: path.join(homeDir, '.codex'),
      configPath: path.join(homeDir, '.codex', 'config.toml'),
    },
    cursor: {
      name: 'Cursor',
      detectDir: path.join(homeDir, '.cursor'),
      configPath: path.join(homeDir, '.cursor', 'hooks.json'),
    },
    tern: {
      name: 'Tern',
      detectDir: ternDataDir,
      pluginDir: ternPluginDir,
      configPath: path.join(ternPluginDir, 'window.luau'),
      manifestPath: path.join(ternPluginDir, 'plugin.toml'),
    },
    'ego-lite': {
      name: 'ego lite',
      detectDir: path.join(homeDir, '.ego-browser'),
      altDetectDir: path.join(homeDir, '.local', 'share', 'ego'),
      configPath: egoLaunchAgentPath,
    },
  };
}

// ---------- Antigravity (~/.gemini/config/hooks.json) ----------

function isAntigravityInstalled(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const json = readJsonSafe(configPath, {});
    return Boolean(json && json[HOOK_MARKER] && json[HOOK_MARKER].enabled !== false);
  } catch {
    return false;
  }
}

function installAntigravity(configPath, opts) {
  backupFile(configPath);
  const json = readJsonSafe(configPath, {});
  json[HOOK_MARKER] = {
    enabled: true,
    PreInvocation: [
      {
        type: 'command',
        command: buildHookCommand('antigravity', '--event PreInvocation', opts),
        timeout: 5,
      },
    ],
    Stop: [
      {
        type: 'command',
        command: buildHookCommand('antigravity', '--event Stop', opts),
        timeout: 10,
      },
    ],
  };
  writeJsonAtomic(configPath, json);
  return { ok: true, agent: 'antigravity', configPath };
}

function uninstallAntigravity(configPath) {
  if (!fs.existsSync(configPath)) return { ok: true, agent: 'antigravity', changed: false };
  const json = readJsonSafe(configPath, {});
  if (!(HOOK_MARKER in json)) return { ok: true, agent: 'antigravity', changed: false };
  delete json[HOOK_MARKER];
  writeJsonAtomic(configPath, json);
  return { ok: true, agent: 'antigravity', changed: true, configPath };
}

// ---------- Claude Code (~/.claude/settings.json) ----------

function isClaudeHookEntryOurs(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.command === 'string' && entry.command.includes(HOOK_MARKER)) return true;
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(HOOK_MARKER));
  }
  return false;
}

function isClaudeInstalled(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const json = readJsonSafe(configPath, {});
    const stop = json?.hooks?.Stop;
    return Array.isArray(stop) && stop.some(isClaudeHookEntryOurs);
  } catch {
    return false;
  }
}

function installClaude(configPath, opts) {
  backupFile(configPath);
  const json = readJsonSafe(configPath, {});
  if (!json.hooks || typeof json.hooks !== 'object') json.hooks = {};

  const events = [
    { key: 'UserPromptSubmit', includeMatcher: false, cmd: buildHookCommand('claude', '--event UserPromptSubmit', opts), timeout: 5 },
    { key: 'Stop', includeMatcher: false, cmd: buildHookCommand('claude', '--event Stop', opts), timeout: 10 },
    { key: 'Notification', includeMatcher: true, matcher: '', cmd: buildHookCommand('claude', '--event Notification', opts), timeout: 10 },
  ];

  for (const ev of events) {
    const existing = Array.isArray(json.hooks[ev.key]) ? json.hooks[ev.key] : [];
    const filtered = existing.filter((item) => !isClaudeHookEntryOurs(item));
    const entry = {
      hooks: [
        {
          type: 'command',
          command: ev.cmd,
          timeout: ev.timeout,
        },
      ],
    };
    if (ev.includeMatcher) {
      entry.matcher = ev.matcher;
    }
    filtered.push(entry);
    json.hooks[ev.key] = filtered;
  }

  writeJsonAtomic(configPath, json);
  return { ok: true, agent: 'claude', configPath };
}

function uninstallClaude(configPath) {
  if (!fs.existsSync(configPath)) return { ok: true, agent: 'claude', changed: false };
  const json = readJsonSafe(configPath, {});
  if (!json.hooks || typeof json.hooks !== 'object') return { ok: true, agent: 'claude', changed: false };

  let changed = false;
  for (const key of ['UserPromptSubmit', 'Stop', 'Notification']) {
    if (!Array.isArray(json.hooks[key])) continue;
    const before = json.hooks[key].length;
    json.hooks[key] = json.hooks[key].filter((item) => !isClaudeHookEntryOurs(item));
    if (json.hooks[key].length !== before) changed = true;
    if (json.hooks[key].length === 0) delete json.hooks[key];
  }
  if (changed) writeJsonAtomic(configPath, json);
  return { ok: true, agent: 'claude', changed, configPath };
}

// ---------- Codex CLI (~/.codex/config.toml) ----------

function isCodexInstalled(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    return /^\s*notify\s*=.*agent-notices/m.test(raw);
  } catch {
    return false;
  }
}

function installCodex(configPath, opts = {}) {
  backupFile(configPath);
  const nodePath = opts.nodePath || process.execPath;
  const cliPath = opts.cliPath || CLI_ENTRY;
  const notifyLine = `notify = [${JSON.stringify(nodePath)}, ${JSON.stringify(cliPath)}, "hook", "codex"]`;

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  let content = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';

  const notifyRegex = /^\s*notify\s*=\s*\[[^\]]*\]\s*$/m;
  if (notifyRegex.test(content)) {
    if (content.match(notifyRegex)[0].includes(HOOK_MARKER) || opts.force) {
      content = content.replace(notifyRegex, notifyLine);
    } else {
      return {
        ok: false,
        agent: 'codex',
        error: 'Codex config.toml already has a custom notify hook; pass --force to replace it.',
        configPath,
      };
    }
  } else {
    // Insert at top level before first [table] section so it belongs to root table
    const firstSectionIdx = content.search(/^\s*\[/m);
    if (firstSectionIdx === -1) {
      content = (content.trimEnd() ? content.trimEnd() + '\n' : '') + notifyLine + '\n';
    } else {
      const before = content.slice(0, firstSectionIdx).trimEnd();
      const after = content.slice(firstSectionIdx);
      content = (before ? before + '\n' : '') + notifyLine + '\n\n' + after;
    }
  }

  fs.writeFileSync(configPath, content, 'utf8');
  return { ok: true, agent: 'codex', configPath };
}

function uninstallCodex(configPath) {
  if (!fs.existsSync(configPath)) return { ok: true, agent: 'codex', changed: false };
  const raw = fs.readFileSync(configPath, 'utf8');
  const next = raw.replace(/^\s*notify\s*=.*agent-notices.*\r?\n?/m, '');
  if (next === raw) return { ok: true, agent: 'codex', changed: false };
  fs.writeFileSync(configPath, next, 'utf8');
  return { ok: true, agent: 'codex', changed: true, configPath };
}

// ---------- Cursor (~/.cursor/hooks.json) ----------

function isCursorInstalled(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const json = readJsonSafe(configPath, {});
    const stop = json?.hooks?.stop;
    return Array.isArray(stop) && stop.some((h) => typeof h?.command === 'string' && h.command.includes(HOOK_MARKER));
  } catch {
    return false;
  }
}

function installCursor(configPath, opts) {
  backupFile(configPath);
  const json = readJsonSafe(configPath, { version: 1, hooks: {} });
  if (!json.version) json.version = 1;
  if (!json.hooks || typeof json.hooks !== 'object') json.hooks = {};

  const specs = [
    { key: 'beforeSubmitPrompt', cmd: buildHookCommand('cursor', '--event beforeSubmitPrompt', opts) },
    { key: 'stop', cmd: buildHookCommand('cursor', '--event stop', opts) },
  ];

  for (const s of specs) {
    const arr = Array.isArray(json.hooks[s.key]) ? json.hooks[s.key] : [];
    const filtered = arr.filter((h) => !(typeof h?.command === 'string' && h.command.includes(HOOK_MARKER)));
    filtered.push({ command: s.cmd });
    json.hooks[s.key] = filtered;
  }

  writeJsonAtomic(configPath, json);
  return { ok: true, agent: 'cursor', configPath };
}

function uninstallCursor(configPath) {
  if (!fs.existsSync(configPath)) return { ok: true, agent: 'cursor', changed: false };
  const json = readJsonSafe(configPath, {});
  if (!json.hooks) return { ok: true, agent: 'cursor', changed: false };
  let changed = false;
  for (const key of ['beforeSubmitPrompt', 'stop']) {
    if (!Array.isArray(json.hooks[key])) continue;
    const before = json.hooks[key].length;
    json.hooks[key] = json.hooks[key].filter((h) => !(typeof h?.command === 'string' && h.command.includes(HOOK_MARKER)));
    if (json.hooks[key].length !== before) changed = true;
    if (json.hooks[key].length === 0) delete json.hooks[key];
  }
  if (changed) writeJsonAtomic(configPath, json);
  return { ok: true, agent: 'cursor', changed, configPath };
}

// ---------- Tern 原生窗口插件 (~/Library/Application Support/Tern/plugins/agent-notices) ----------

export function buildTernPluginManifest() {
  return [
    'schema = 1',
    `id = "${HOOK_MARKER}"`,
    'name = "AgentNotices"',
    'version = "0.1.0"',
    'description = "Forward Tern agent_state and agent_finished events to AgentNotices notifications."',
    'window = "window.luau"',
    '',
  ].join('\n');
}

export function buildTernWindowLua({ nodePath = null, cliPath = CLI_ENTRY } = {}) {
  const resolvedNode = resolveStableNodePath(nodePath);
  return `-- AgentNotices Tern Window Plugin (auto-generated by agent-notices install tern)
local NODE_PATH = ${JSON.stringify(resolvedNode)}
local CLI_PATH = ${JSON.stringify(cliPath)}

local lastStateByPane: { [string]: string } = {}
local hasWorkedInTurn: { [string]: boolean } = {}

local function paneKey(pane: any): string
\tif type(pane) == "number" then
\t\treturn string.format("%.0f", pane)
\tend
\treturn tostring(pane or "")
end

local function nonNull(v: any): any
\tif v == nil or v == tern.json.null then
\t\treturn nil
\tend
\treturn v
end

local function findAgentInfo(cx: any, pane: any): { [string]: any }
\tlocal out: { [string]: any } = {}
\tlocal wantKey = paneKey(pane)
\tlocal okAgents, agents = pcall(function()
\t\treturn cx.agents:list()
\tend)
\tif okAgents and type(agents) == "table" then
\t\tfor _, item in agents do
\t\t\tif paneKey(item.pane) == wantKey then
\t\t\t\tout.command = nonNull(item.command)
\t\t\t\tout.model = nonNull(item.model)
\t\t\t\tout.cwd = nonNull(item.cwd)
\t\t\t\tout.state = nonNull(item.state)
\t\t\t\tout.lastMessage = nonNull(item.last_message)
\t\t\t\tbreak
\t\t\tend
\t\tend
\tend

\tlocal tabId: any = nil
\tlocal okPanes, panes = pcall(function()
\t\treturn cx.session:panes()
\tend)
\tif okPanes and type(panes) == "table" then
\t\tfor _, p in panes do
\t\t\tif paneKey(p.pane) == wantKey then
\t\t\t\tif not out.cwd then
\t\t\t\t\tout.cwd = nonNull(p.cwd)
\t\t\t\tend
\t\t\t\tout.title = nonNull(p.title)
\t\t\t\tout.program = nonNull(p.program)
\t\t\t\ttabId = nonNull(p.tab)
\t\t\t\tbreak
\t\t\tend
\t\tend
\tend

\tif tabId == nil then
\t\tlocal okTabOf, tId = pcall(function()
\t\t\treturn cx.session:tab_of(pane)
\t\tend)
\t\tif okTabOf and tId ~= nil then
\t\t\ttabId = tId
\t\tend
\tend

\tlocal sessionId: any = nil
\tif tabId ~= nil then
\t\tlocal wantTabKey = paneKey(tabId)
\t\tlocal okTabs, tabs = pcall(function()
\t\t\treturn cx.session:tabs()
\t\tend)
\t\tif okTabs and type(tabs) == "table" then
\t\t\tfor _, t in tabs do
\t\t\t\tif paneKey(t.id) == wantTabKey then
\t\t\t\t\tout.tabName = nonNull(t.name)
\t\t\t\t\tsessionId = nonNull(t.session)
\t\t\t\t\tbreak
\t\t\t\tend
\t\t\tend
\t\tend
\tend

\tlocal okSessions, sessions = pcall(function()
\t\treturn cx.session:sessions()
\tend)
\tif okSessions and type(sessions) == "table" then
\t\tlocal wantSessKey = if sessionId ~= nil then paneKey(sessionId) else ""
\t\tlocal wantTabKey = if tabId ~= nil then paneKey(tabId) else ""
\t\tlocal currentSessName: string? = nil
\t\tfor _, s in sessions do
\t\t\tlocal sName = nonNull(s.name)
\t\t\tif s.current and type(sName) == "string" and sName ~= "" then
\t\t\t\tcurrentSessName = sName
\t\t\tend
\t\t\tif wantSessKey ~= "" and paneKey(s.id) == wantSessKey and type(sName) == "string" then
\t\t\t\tout.sessionName = sName
\t\t\t\tbreak
\t\t\tend
\t\t\tif wantSessKey == "" and wantTabKey ~= "" and type(s.tabs) == "table" then
\t\t\t\tfor _, stId in s.tabs do
\t\t\t\t\tif paneKey(stId) == wantTabKey and type(sName) == "string" then
\t\t\t\t\t\tout.sessionName = sName
\t\t\t\t\t\tbreak
\t\t\t\t\tend
\t\t\t\tend
\t\t\tend
\t\tend
\t\tif not out.sessionName and currentSessName then
\t\t\tout.sessionName = currentSessName
\t\tend
\tend

\treturn out
end

local function emitHook(eventName: string, payload: { [string]: any })
\tlocal okEncode, encoded = pcall(function()
\t\treturn tern.json.encode(payload)
\tend)
\tif not okEncode or type(encoded) ~= "string" then
\t\treturn
\tend
\tpcall(function()
\t\ttern.process.run(
\t\t\t{ NODE_PATH, CLI_PATH, "hook", "tern", "--event", eventName },
\t\t\t{ stdin = encoded, timeout_ms = 5000 },
\t\t\tfunction() end
\t\t)
\tend)
end

tern.on("agent_state", function(ev, cx)
\tlocal key = paneKey(ev.pane)
\tlocal nextState = nonNull(ev.new)
\tlocal oldState = nonNull(ev.old) or lastStateByPane[key]
\tif type(nextState) == "string" then
\t\tlastStateByPane[key] = nextState
\tend

\tif nextState == "working" then
\t\thasWorkedInTurn[key] = true
\telseif nextState == "idle" or nextState == "exited" then
\t\thasWorkedInTurn[key] = false
\t\treturn
\telseif nextState == "waiting_input" then
\t\t-- 打开新 Agent 页面（old == nil）或空闲等待首条输入时静默，仅在任务运行中途停下等待输入/授权时通知
\t\tif oldState ~= "working" and not hasWorkedInTurn[key] then
\t\t\treturn
\t\tend
\telse
\t\treturn
\tend

\tif oldState == nextState then
\t\treturn
\tend

\tlocal info = findAgentInfo(cx, ev.pane)
\temitHook("agent_state", {
\t\tevent = "agent_state",
\t\tpane = key,
\t\told = oldState,
\t\tnew = nextState,
\t\tcwd = info.cwd,
\t\ttitle = info.title,
\t\tsessionName = info.sessionName,
\t\ttabName = info.tabName,
\t\tcommand = info.command,
\t\tprogram = info.program,
\t\tmodel = info.model,
\t\tlastMessage = info.lastMessage,
\t\twindowKey = tern.getenv("TERN_WINDOW_KEY") or "",
\t})
end)

tern.on("agent_finished", function(ev, cx)
\tlocal key = paneKey(ev.pane)
\tlocal prevState = lastStateByPane[key]
\tlocal res = nonNull(ev.result) or "done"
\tlocal wasWorking = (hasWorkedInTurn[key] == true or prevState == "working")
\thasWorkedInTurn[key] = false
\tlastStateByPane[key] = "idle"

\tif not wasWorking and (res == "exited" or res == "closed") then
\t\treturn
\tend

\tlocal info = findAgentInfo(cx, ev.pane)
\temitHook("agent_finished", {
\t\tevent = "agent_finished",
\t\tpane = key,
\t\tresult = res,
\t\twasWorking = wasWorking,
\t\tcwd = info.cwd,
\t\ttitle = info.title,
\t\tsessionName = info.sessionName,
\t\ttabName = info.tabName,
\t\tcommand = info.command,
\t\tprogram = info.program,
\t\tmodel = info.model,
\t\tlastMessage = info.lastMessage,
\t\twindowKey = tern.getenv("TERN_WINDOW_KEY") or "",
\t})
end)
`;
}

function isTernInstalled(ternPaths) {
  return fs.existsSync(ternPaths.manifestPath) && fs.existsSync(ternPaths.configPath);
}

function reloadTernPlugin(homeDir, pluginId = null) {
  const ternBin = resolveTernBin(homeDir);
  const args = pluginId ? ['plugin', 'reload', pluginId, '--json'] : ['plugin', 'reload', '--json'];
  const res = spawnSync(ternBin, args, { encoding: 'utf8', timeout: 5000 });
  let reloaded = res.status === 0;
  if (!reloaded && pluginId && res.stdout) {
    try {
      const parsed = JSON.parse(res.stdout);
      const list = Array.isArray(parsed?.plugins) ? parsed.plugins : [];
      reloaded = list.some((p) => p?.id === pluginId && p?.status === 'ready');
    } catch {
      // ignore parse errors
    }
  }
  return { reloaded, stderr: (res.stderr || '').trim() };
}

function installTern(ternPaths, opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  fs.mkdirSync(ternPaths.pluginDir, { recursive: true });
  writeTextAtomic(ternPaths.manifestPath, buildTernPluginManifest());
  writeTextAtomic(ternPaths.configPath, buildTernWindowLua(opts));

  let reloaded = false;
  if (!opts.skipRuntimeReload && homeDir === os.homedir()) {
    const r = reloadTernPlugin(homeDir, HOOK_MARKER);
    reloaded = r.reloaded;
  }

  return { ok: true, agent: 'tern', configPath: ternPaths.configPath, reloaded };
}

function uninstallTern(ternPaths, opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  let changed = false;

  for (const filePath of [ternPaths.configPath, ternPaths.manifestPath]) {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      changed = true;
    }
  }
  try {
    if (fs.existsSync(ternPaths.pluginDir) && fs.readdirSync(ternPaths.pluginDir).length === 0) {
      fs.rmdirSync(ternPaths.pluginDir);
    }
  } catch {
    // ignore
  }

  if (changed && !opts.skipRuntimeReload && homeDir === os.homedir()) {
    reloadTernPlugin(homeDir, null);
  }

  return { ok: true, agent: 'tern', changed, configPath: ternPaths.configPath };
}

// ---------- ego lite 状态监听服务 (macOS LaunchAgent) ----------

export function buildEgoLiteLaunchAgentPlist({
  nodePath = process.execPath,
  cliPath = CLI_ENTRY,
  homeDir = os.homedir(),
  logPath = null,
} = {}) {
  const resolvedLog = logPath || path.join(getDataDir(), 'ego-lite-watcher.log');
  const envPath = process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(EGO_LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(cliPath)}</string>
    <string>watch</string>
    <string>ego-lite</string>
    <string>--quiet</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(homeDir)}</string>
    <key>PATH</key>
    <string>${escapeXml(envPath)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(resolvedLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(resolvedLog)}</string>
</dict>
</plist>
`;
}

function isEgoLiteInstalled(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    return raw.includes(HOOK_MARKER) && raw.includes('ego-lite');
  } catch {
    return false;
  }
}

function installEgoLite(configPath, opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const isRealMac = process.platform === 'darwin' && homeDir === os.homedir() && !opts.skipServiceControl;

  if (process.platform === 'darwin') {
    const plistContent = buildEgoLiteLaunchAgentPlist({
      nodePath: opts.nodePath || process.execPath,
      cliPath: opts.cliPath || CLI_ENTRY,
      homeDir,
    });
    writeTextAtomic(configPath, plistContent);

    let serviceStarted = false;
    if (isRealMac) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
      const domain = `gui/${uid}`;
      spawnSync('/bin/launchctl', ['bootout', domain, configPath], { stdio: 'ignore', timeout: 4000 });
      const boot = spawnSync('/bin/launchctl', ['bootstrap', domain, configPath], { encoding: 'utf8', timeout: 5000 });
      serviceStarted = boot.status === 0;
    }
    return { ok: true, agent: 'ego-lite', configPath, serviceStarted };
  }

  writeJsonAtomic(configPath, {
    enabled: true,
    agent: 'ego-lite',
    command: [opts.nodePath || process.execPath, opts.cliPath || CLI_ENTRY, 'watch', 'ego-lite'],
  });
  return { ok: true, agent: 'ego-lite', configPath, serviceStarted: false };
}

function uninstallEgoLite(configPath, opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const isRealMac = process.platform === 'darwin' && homeDir === os.homedir() && !opts.skipServiceControl;

  if (isRealMac) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const domain = `gui/${uid}`;
    if (fs.existsSync(configPath)) {
      spawnSync('/bin/launchctl', ['bootout', domain, configPath], { stdio: 'ignore', timeout: 4000 });
    } else {
      spawnSync('/bin/launchctl', ['bootout', `${domain}/${EGO_LAUNCHD_LABEL}`], { stdio: 'ignore', timeout: 4000 });
    }
    const status = isEgoLiteWatcherRunning();
    if (status.running && status.pid) {
      try {
        process.kill(status.pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  if (!fs.existsSync(configPath)) {
    return { ok: true, agent: 'ego-lite', changed: false };
  }
  fs.unlinkSync(configPath);
  return { ok: true, agent: 'ego-lite', changed: true, configPath };
}

// ---------- Public API ----------

export function getHooksStatus({ homeDir = os.homedir() } = {}) {
  const paths = getAgentPaths(homeDir);
  const isRealHome = homeDir === os.homedir();
  const ternDetected =
    fs.existsSync(paths.tern.detectDir) ||
    (isRealHome && process.platform === 'darwin' && fs.existsSync('/Applications/Tern.app'));
  const egoDetected =
    fs.existsSync(paths['ego-lite'].detectDir) ||
    fs.existsSync(paths['ego-lite'].altDetectDir) ||
    (isRealHome && process.platform === 'darwin' && fs.existsSync('/Applications/ego lite.app'));
  const egoRuntime = isRealHome ? isEgoLiteWatcherRunning() : { running: false, pid: null };

  return {
    antigravity: {
      name: paths.antigravity.name,
      detected: fs.existsSync(paths.antigravity.detectDir),
      installed: isAntigravityInstalled(paths.antigravity.configPath),
      configPath: paths.antigravity.configPath,
    },
    claude: {
      name: paths.claude.name,
      detected: fs.existsSync(paths.claude.detectDir),
      installed: isClaudeInstalled(paths.claude.configPath),
      configPath: paths.claude.configPath,
    },
    codex: {
      name: paths.codex.name,
      detected: fs.existsSync(paths.codex.detectDir),
      installed: isCodexInstalled(paths.codex.configPath),
      configPath: paths.codex.configPath,
    },
    cursor: {
      name: paths.cursor.name,
      detected: fs.existsSync(paths.cursor.detectDir),
      installed: isCursorInstalled(paths.cursor.configPath),
      configPath: paths.cursor.configPath,
    },
    tern: {
      name: paths.tern.name,
      mode: 'plugin',
      detected: ternDetected,
      installed: isTernInstalled(paths.tern),
      configPath: paths.tern.configPath,
    },
    'ego-lite': {
      name: paths['ego-lite'].name,
      mode: 'watcher',
      detected: egoDetected,
      installed: isEgoLiteInstalled(paths['ego-lite'].configPath),
      running: egoRuntime.running,
      pid: egoRuntime.pid,
      configPath: paths['ego-lite'].configPath,
    },
  };
}

export function installHooks(targets = ['auto'], opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const paths = getAgentPaths(homeDir);
  const status = getHooksStatus({ homeDir });

  let resolved = targets;
  if (!targets || targets.length === 0 || targets.includes('auto')) {
    resolved = Object.entries(status)
      .filter(([, info]) => info.detected)
      .map(([k]) => k);
    if (resolved.length === 0) resolved = ['antigravity'];
  } else if (targets.includes('all')) {
    resolved = [...ALL_AGENTS];
  } else {
    resolved = Array.from(
      new Set(
        targets.map((t) => {
          const norm = normalizeAgentAlias(t);
          return norm === 'agy_cli' ? 'antigravity' : norm;
        })
      )
    );
  }

  const results = [];
  for (const agent of resolved) {
    switch (agent) {
      case 'antigravity':
        results.push(installAntigravity(paths.antigravity.configPath, opts));
        break;
      case 'claude':
        results.push(installClaude(paths.claude.configPath, opts));
        break;
      case 'codex':
        results.push(installCodex(paths.codex.configPath, opts));
        break;
      case 'cursor':
        results.push(installCursor(paths.cursor.configPath, opts));
        break;
      case 'tern':
        results.push(installTern(paths.tern, { ...opts, homeDir }));
        break;
      case 'ego-lite':
        results.push(installEgoLite(paths['ego-lite'].configPath, { ...opts, homeDir }));
        break;
      default:
        results.push({ ok: false, agent, error: `Unknown agent: ${agent}` });
    }
  }
  return results;
}

export function uninstallHooks(targets = ['all'], opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const paths = getAgentPaths(homeDir);
  const resolved = !targets || targets.length === 0 || targets.includes('all')
    ? [...ALL_AGENTS]
    : Array.from(
        new Set(
          targets.map((t) => {
            const norm = normalizeAgentAlias(t);
            return norm === 'agy_cli' ? 'antigravity' : norm;
          })
        )
      );

  const results = [];
  for (const agent of resolved) {
    switch (agent) {
      case 'antigravity':
        results.push(uninstallAntigravity(paths.antigravity.configPath));
        break;
      case 'claude':
        results.push(uninstallClaude(paths.claude.configPath));
        break;
      case 'codex':
        results.push(uninstallCodex(paths.codex.configPath));
        break;
      case 'cursor':
        results.push(uninstallCursor(paths.cursor.configPath));
        break;
      case 'tern':
        results.push(uninstallTern(paths.tern, { ...opts, homeDir }));
        break;
      case 'ego-lite':
        results.push(uninstallEgoLite(paths['ego-lite'].configPath, { ...opts, homeDir }));
        break;
      default:
        results.push({ ok: false, agent, error: `Unknown agent: ${agent}` });
    }
  }
  return results;
}
