import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notices-test-'));
process.env.AGENT_NOTICES_HOME = path.join(tmpRoot, 'data');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/agent-notices.mjs');

const { DEFAULT_CONFIG, isDndActive, isWithinQuietHours, loadConfig, saveConfig, setDnd } = await import('../src/config.mjs');
const { appendHistory, checkAndRecordDedupe, clearHistory, consumeTurnDuration, formatDuration, getUnreadCount, markAllRead, markTurnStart, readHistory } = await import('../src/store.mjs');
const { cleanText, extractLastAssistantText, isAntigravitySubagentTranscript } = await import('../src/summary.mjs');
const { evaluatePolicy } = await import('../src/policy.mjs');
const { resolveSoundName } = await import('../src/channels/sound.mjs');
const { adaptHookEvent } = await import('../src/adapters/index.mjs');
const { inferTerminalFocusTarget } = await import('../src/adapters/antigravity.mjs');
const { createEgoLiteStateTracker, parseEgoStateFilename, readEgoStateSnapshot } = await import('../src/watchers/ego-lite-watcher.mjs');
const { buildDingTalkRequest, buildFeishuPayload, buildWeComPayload } = await import('../src/channels/webhook.mjs');
const { getHooksStatus, installHooks, uninstallHooks } = await import('../src/hooks-installer.mjs');
const { createUiServer } = await import('../src/ui/server.mjs');

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('config save, deep merge, DND, and cross-midnight quiet hours', () => {
  const initial = loadConfig();
  assert.equal(initial.popup.style, 'card');

  saveConfig({ popup: { style: 'modal' } });
  const updated = loadConfig();
  assert.equal(updated.popup.style, 'modal');
  assert.equal(updated.popup.position, DEFAULT_CONFIG.popup.position);

  setDnd({ enabled: true, minutes: 30 });
  assert.equal(isDndActive(loadConfig()).active, true);
  assert.equal(isDndActive(loadConfig()).reason, 'dnd_until');

  setDnd({ enabled: false });
  assert.equal(isDndActive(loadConfig()).active, false);

  assert.equal(isWithinQuietHours('23:00', '08:00', new Date(2026, 10, 25, 23, 30)), true);
  assert.equal(isWithinQuietHours('23:00', '08:00', new Date(2026, 10, 25, 2, 15)), true);
  assert.equal(isWithinQuietHours('23:00', '08:00', new Date(2026, 10, 25, 14, 0)), false);
});

test('store turn duration, dedupe, and history unread tracking', () => {
  markTurnStart('agy:conv-1', { reset: true }, 1000);
  markTurnStart('agy:conv-1', { reset: false }, 5000);
  const dur = consumeTurnDuration('agy:conv-1', 46_000);
  assert.equal(dur, 45_000);
  assert.equal(consumeTurnDuration('agy:conv-1', 50_000), null);
  assert.equal(formatDuration(84_000), '1m 24s');

  assert.equal(checkAndRecordDedupe('k1', 3000, 10_000), false);
  assert.equal(checkAndRecordDedupe('k1', 3000, 11_000), true);
  assert.equal(checkAndRecordDedupe('k1', 3000, 14_000), false);

  clearHistory();
  appendHistory({ id: 'h1', agent: 'antigravity', kind: 'done', title: 'Done 1', project: 'notices' });
  appendHistory({ id: 'h2', agent: 'claude', kind: 'error', title: 'Err 2', project: 'app' });
  assert.equal(getUnreadCount(), 2);
  assert.equal(readHistory({ limit: 10 }).length, 2);
  assert.equal(readHistory({ agent: 'claude' }).length, 1);

  markAllRead();
  assert.equal(getUnreadCount(), 0);
});

test('transcript tail extraction supports Antigravity and Claude Code formats', () => {
  const agyTranscript = path.join(tmpRoot, 'agy.jsonl');
  fs.writeFileSync(
    agyTranscript,
    [
      JSON.stringify({ type: 'USER_INPUT', content: '重构弹窗模块' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '## 完成\n已重构 `NoticesPopup.swift` 并通过全部测试。' }),
    ].join('\n') + '\n',
    'utf8'
  );
  const agyText = extractLastAssistantText(agyTranscript);
  assert.match(agyText, /已重构/);
  assert.equal(cleanText(agyText, 80), '完成 已重构 NoticesPopup.swift 并通过全部测试。');
  assert.equal(cleanText('第一段\n\n第二段', 80), '第一段 · 第二段');

  const claudeTranscript = path.join(tmpRoot, 'claude.jsonl');
  fs.writeFileSync(
    claudeTranscript,
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'All 12 unit tests passed.' }] },
    }) + '\n',
    'utf8'
  );
  assert.equal(extractLastAssistantText(claudeTranscript), 'All 12 unit tests passed.');
});

test('adapters parse Antigravity, Claude Code, Codex, and Cursor payloads', () => {
  // Antigravity PreInvocation -> Stop
  const pre = adaptHookEvent('antigravity', {
    hookEventName: 'PreInvocation',
    conversationId: 'c-agy-1',
    invocationNum: 1,
    workspacePaths: ['/Users/dev/demo-app'],
  });
  assert.deepEqual(pre.stdout, {});
  assert.equal(pre.event, null);

  const stop = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'c-agy-1',
    workspacePaths: ['/Users/dev/demo-app'],
    terminationReason: 'NO_TOOL_CALL',
    lastUserInput: 'Fix auth bug',
    fullyIdle: true,
  });
  assert.deepEqual(stop.stdout, { decision: 'stop' });
  assert.equal(stop.event.agent, 'antigravity');
  assert.equal(stop.event.project, 'demo-app');
  assert.equal(stop.event.kind, 'done');
  assert.equal(stop.event.focusTarget.bundleId, 'com.google.antigravity');

  // Antigravity ERROR & USER_CANCELED
  const errStop = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'c-agy-err',
    terminationReason: 'ERROR',
    error: 'Network timeout',
  });
  assert.equal(errStop.event.kind, 'error');
  assert.equal(errStop.event.errorText, 'Network timeout');

  const cancelStop = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'c-agy-cancel',
    terminationReason: 'USER_CANCELED',
  });
  assert.equal(cancelStop.event.canceled, true);

  // Claude Code Notification & stop_hook_active recursion guard
  const ccPerm = adaptHookEvent('claude', {
    hook_event_name: 'Notification',
    session_id: 's1',
    cwd: '/tmp/my-repo',
    notification_type: 'permission_prompt',
    message: 'Run rm -rf build?',
  });
  assert.equal(ccPerm.event.kind, 'attention');
  assert.equal(ccPerm.event.title, '等待授权审批');

  const ccLoop = adaptHookEvent('claude', {
    hook_event_name: 'Stop',
    session_id: 's1',
    stop_hook_active: true,
  });
  assert.equal(ccLoop.event, null);

  // Claude Desktop (claude-desktop-3p) entrypoint resolution + sidechain subagent filtering
  const ccDesktopTranscript = path.join(tmpRoot, 'cc-desktop.jsonl');
  fs.writeFileSync(
    ccDesktopTranscript,
    JSON.stringify({
      type: 'assistant',
      entrypoint: 'claude-desktop-3p',
      isSidechain: false,
      message: { content: [{ type: 'text', text: '扩展已完成并打包成功。' }] },
    }) + '\n'
  );
  const ccDesktopStop = adaptHookEvent('claude', {
    hook_event_name: 'Stop',
    session_id: 's-desk',
    cwd: '/Users/dev/tg_cn',
    transcript_path: ccDesktopTranscript,
  }, { env: {} });
  assert.equal(ccDesktopStop.event.focusTarget.appName, 'Claude');
  assert.equal(ccDesktopStop.event.focusTarget.bundleId, 'com.anthropic.claudefordesktop');
  assert.equal(ccDesktopStop.event.isSubagent, false);
  assert.match(ccDesktopStop.event.assistantText, /扩展已完成/);

  const ccSub = adaptHookEvent('claude', {
    hook_event_name: 'SubagentStop',
    session_id: 's-desk',
    cwd: '/Users/dev/tg_cn',
  });
  assert.equal(ccSub.event.isSubagent, true);

  // Codex CLI
  const codex = adaptHookEvent('codex', {
    type: 'agent-turn-complete',
    'thread-id': 'th-1',
    cwd: '/Users/dev/backend',
    'input-messages': ['Add API pagination'],
    'last-assistant-message': 'Added cursor pagination.',
  });
  assert.equal(codex.event.agent, 'codex');
  assert.equal(codex.event.project, 'backend');
  assert.equal(codex.event.assistantText, 'Added cursor pagination.');

  // Cursor
  const cursor = adaptHookEvent('cursor', {
    hook_event_name: 'stop',
    conversation_id: 'cur-1',
    workspace_roots: ['/Users/dev/web'],
    status: 'completed',
    text: 'Refactored navbar.',
  });
  assert.equal(cursor.event.agent, 'cursor');
  assert.equal(cursor.event.focusTarget.appName, 'Cursor');
});

test('policy engine handles thresholds, escalation, sticky urgent, focus downgrade, and cancel', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);

  // Short normal task -> silent
  const pShort = evaluatePolicy({ kind: 'done', durationMs: 2000, canceled: false }, cfg);
  assert.equal(pShort.shouldNotify, false);
  assert.equal(pShort.reason, 'below_min_duration');

  // Short error task -> bypasses threshold and escalates with sticky (defaults to right-edge card)
  const pErr = evaluatePolicy({ kind: 'error', durationMs: 1000, canceled: false }, cfg);
  assert.equal(pErr.shouldNotify, true);
  assert.equal(pErr.tier, 'escalated');
  assert.equal(pErr.channels.popup.style, 'card');
  assert.equal(pErr.channels.popup.sticky, true);

  // Medium task -> normal card (default pill variant)
  const pMed = evaluatePolicy({ kind: 'done', durationMs: 15_000, canceled: false }, cfg);
  assert.equal(pMed.shouldNotify, true);
  assert.equal(pMed.tier, 'normal');
  assert.equal(pMed.channels.popup.style, 'card');
  assert.equal(pMed.channels.popup.cardVariant, 'pill');
  assert.equal(pMed.channels.popup.sticky, false);

  // Switching card variant to Apple liquid glass
  cfg.popup.cardVariant = 'glass';
  const pGlass = evaluatePolicy({ kind: 'done', durationMs: 15_000, canceled: false }, cfg);
  assert.equal(pGlass.channels.popup.cardVariant, 'glass');

  // Long task -> escalated card by default, or modal when explicitly opted in
  const pLong = evaluatePolicy({ kind: 'done', durationMs: 45_000, canceled: false }, cfg);
  assert.equal(pLong.shouldNotify, true);
  assert.equal(pLong.tier, 'escalated');
  assert.equal(pLong.channels.popup.style, 'card');

  cfg.popup.escalatedStyle = 'modal';
  const pLongModal = evaluatePolicy({ kind: 'done', durationMs: 45_000, canceled: false }, cfg);
  assert.equal(pLongModal.channels.popup.style, 'modal');

  // Focused downgrade
  cfg.policy.whenTargetFocused = 'downgrade';
  const pFocus = evaluatePolicy({ kind: 'done', durationMs: 45_000, canceled: false }, cfg, { targetIsFocused: true });
  assert.equal(pFocus.shouldNotify, true);
  assert.equal(pFocus.tier, 'subtle');
  assert.equal(pFocus.channels.popup.style, 'banner');
  assert.equal(pFocus.channels.sound, false);

  // User canceled -> silent
  const pCancel = evaluatePolicy({ kind: 'info', durationMs: 60_000, canceled: true }, cfg);
  assert.equal(pCancel.shouldNotify, false);
  assert.equal(pCancel.reason, 'user_canceled');

  // Subagent completion -> silent by default
  const pSub = evaluatePolicy({ kind: 'done', durationMs: 85_000, canceled: false, isSubagent: true }, cfg);
  assert.equal(pSub.shouldNotify, false);
  assert.equal(pSub.reason, 'subagent');

  // Parent paused waiting for background subagents (fullyIdle === false) -> silent unless urgent
  const pWait = evaluatePolicy({ kind: 'done', durationMs: 90_000, canceled: false, waitingBackground: true }, cfg);
  assert.equal(pWait.shouldNotify, false);
  assert.equal(pWait.reason, 'waiting_background');

  const pWaitErr = evaluatePolicy({ kind: 'error', durationMs: 10_000, canceled: false, waitingBackground: true }, cfg);
  assert.equal(pWaitErr.shouldNotify, true);
  assert.equal(pWaitErr.tier, 'escalated');
});

test('per-agent sound and popup UI profiles distinguish Antigravity 2.0, agy_cli, Tern, and ego lite', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);

  // Distinct sounds per agent & kind (including aliases agy_cli / agy / ecolite)
  assert.equal(resolveSoundName({ agent: 'antigravity', kind: 'done' }, cfg.sound), 'Glass');
  assert.equal(resolveSoundName({ agent: 'antigravity', kind: 'attention' }, cfg.sound), 'Ping');
  assert.equal(resolveSoundName({ agent: 'agy_cli', kind: 'done' }, cfg.sound), 'Purr');
  assert.equal(resolveSoundName({ agent: 'agy', kind: 'attention' }, cfg.sound), 'Tink');
  assert.equal(resolveSoundName({ agent: 'agy-cli', kind: 'error' }, cfg.sound), 'Sosumi');
  assert.equal(resolveSoundName({ agent: 'tern', kind: 'done' }, cfg.sound), 'Hero');
  assert.equal(resolveSoundName({ agent: 'tern', kind: 'attention' }, cfg.sound), 'Submarine');
  assert.equal(resolveSoundName({ agent: 'tern', kind: 'error' }, cfg.sound), 'Sosumi');
  assert.equal(resolveSoundName({ agent: 'ecolite', kind: 'attention' }, cfg.sound), 'Morse');
  assert.equal(resolveSoundName({ agent: 'ego-lite', kind: 'done' }, cfg.sound), 'Bottle');
  assert.equal(resolveSoundName({ agent: 'ego-lite', kind: 'error' }, cfg.sound), 'Funk');

  // Distinct popup UI layouts/variants/positions/accents per agent
  const agyPlan = evaluatePolicy({ agent: 'antigravity', kind: 'done', durationMs: 20_000 }, cfg);
  assert.equal(agyPlan.channels.popup.cardVariant, 'pill');
  assert.equal(agyPlan.channels.popup.position, 'top-right');
  assert.equal(agyPlan.channels.popup.accentPreset, 'antigravity');

  const cliPlan = evaluatePolicy({ agent: 'agy_cli', kind: 'done', durationMs: 20_000 }, cfg);
  assert.equal(cliPlan.channels.popup.cardVariant, 'pill');
  assert.equal(cliPlan.channels.popup.position, 'top-right');
  assert.equal(cliPlan.channels.popup.accentPreset, 'agy_cli');

  const ternPlan = evaluatePolicy({ agent: 'tern', kind: 'done', durationMs: 20_000 }, cfg);
  assert.equal(ternPlan.channels.popup.cardVariant, 'glass');
  assert.equal(ternPlan.channels.popup.position, 'top-right');
  assert.equal(ternPlan.channels.popup.accentPreset, 'tern');

  const egoPlan = evaluatePolicy({ agent: 'ecolite', kind: 'attention', durationMs: null }, cfg);
  assert.equal(egoPlan.channels.popup.cardVariant, 'glass');
  assert.equal(egoPlan.channels.popup.position, 'bottom-right');
  assert.equal(egoPlan.channels.popup.accentPreset, 'ego-lite');
  assert.equal(egoPlan.channels.popup.sticky, true);
});

test('Antigravity subagent detection and waitingBackground timer persistence', () => {
  const mainTranscript = path.join(tmpRoot, 'main-session.jsonl');
  fs.writeFileSync(
    mainTranscript,
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>帮我做个功能</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '已完成全部功能。' }),
    ].join('\n') + '\n'
  );
  assert.equal(isAntigravitySubagentTranscript(mainTranscript), false);

  const subTranscript = path.join(tmpRoot, 'subagent-session.jsonl');
  fs.writeFileSync(
    subTranscript,
    [
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=parent-conv content=Generate image' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Done. Sent the final image path to the parent agent.' }),
    ].join('\n') + '\n'
  );
  assert.equal(isAntigravitySubagentTranscript(subTranscript), true);

  // Subagent Stop event should be flagged isSubagent = true
  const subStop = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'sub-1',
    transcriptPath: subTranscript,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
  }, { config: DEFAULT_CONFIG });
  assert.equal(subStop.event.isSubagent, true);

  // Parent session pauses with fullyIdle=false, wakes up again, then finishes with fullyIdle=true -> preserves total timer!
  adaptHookEvent('antigravity', { hookEventName: 'PreInvocation', conversationId: 'parent-timer', invocationNum: 1 }, { config: DEFAULT_CONFIG });
  const midPause = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'parent-timer',
    transcriptPath: mainTranscript,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false,
  }, { config: DEFAULT_CONFIG });
  assert.equal(midPause.event.isSubagent, false);
  assert.equal(midPause.event.waitingBackground, true);
  assert.equal(midPause.event.durationMs, null);

  // Wake-up PreInvocation with invocationNum=1 must NOT reset startedAt while waitingBackground was set
  adaptHookEvent('antigravity', { hookEventName: 'PreInvocation', conversationId: 'parent-timer', invocationNum: 1 }, { config: DEFAULT_CONFIG });
  const finalStop = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'parent-timer',
    transcriptPath: mainTranscript,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
  }, { config: DEFAULT_CONFIG });
  assert.equal(finalStop.event.waitingBackground, false);
  assert.equal(typeof finalStop.event.durationMs, 'number');
});

test('webhook payloads and HMAC signatures generate valid structures', () => {
  const event = {
    agent: 'antigravity',
    agentLabel: 'Antigravity',
    kind: 'done',
    title: '任务已完成',
    message: '全部测试通过',
    project: 'notices',
    durationMs: 65_000,
  };

  const feishu = buildFeishuPayload(event, { secret: 'my-secret', timestampSec: 1700000000 });
  assert.equal(feishu.msg_type, 'interactive');
  assert.equal(feishu.card.header.template, 'green');
  assert.equal(feishu.timestamp, '1700000000');
  assert.ok(feishu.sign && feishu.sign.length > 20);

  const dt = buildDingTalkRequest(event, {
    url: 'https://oapi.dingtalk.com/robot/send?access_token=abc',
    secret: 'SEC123',
    timestampMs: 1700000000000,
  });
  assert.match(dt.url, /timestamp=1700000000000&sign=/);
  assert.equal(dt.body.msgtype, 'markdown');

  const wecom = buildWeComPayload(event);
  assert.equal(wecom.msgtype, 'markdown');
  assert.match(wecom.markdown.content, /notices/);
});

test('hook installer safely merges, preserves existing hooks, and uninstalls cleanly across all 6 agents', () => {
  const fakeHome = path.join(tmpRoot, 'fake-home');
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });
  fs.mkdirSync(
    process.platform === 'darwin'
      ? path.join(fakeHome, 'Library', 'Application Support', 'Tern')
      : path.join(fakeHome, '.config', 'tern'),
    { recursive: true }
  );
  fs.mkdirSync(path.join(fakeHome, '.ego-browser', 'state'), { recursive: true });

  // Pre-seed user's own hooks to ensure we never clobber them
  fs.writeFileSync(
    path.join(fakeHome, '.gemini', 'config', 'hooks.json'),
    JSON.stringify({ 'my-existing-linter': { PostToolUse: [] } }, null, 2)
  );
  fs.writeFileSync(
    path.join(fakeHome, '.claude', 'settings.json'),
    JSON.stringify({ model: 'opus', hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo custom' }] }] } }, null, 2)
  );
  fs.writeFileSync(
    path.join(fakeHome, '.codex', 'config.toml'),
    'model = "gpt-5"\n\n[mcp_servers.demo]\ncommand = "npx"\n'
  );

  const installed = installHooks(['all'], {
    homeDir: fakeHome,
    skipRuntimeReload: true,
    skipServiceControl: true,
  });
  assert.equal(installed.length, 6);
  assert.equal(installed.every((r) => r.ok), true);

  // Idempotent re-install must not duplicate Claude hooks; alias "ecolite" resolves to "ego-lite"
  installHooks(['all'], { homeDir: fakeHome, skipRuntimeReload: true, skipServiceControl: true });
  const aliasInstall = installHooks(['ecolite'], { homeDir: fakeHome, skipServiceControl: true });
  assert.equal(aliasInstall[0].ok, true);
  assert.equal(aliasInstall[0].agent, 'ego-lite');

  const claudeJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeJson.model, 'opus');
  assert.equal(claudeJson.hooks.Stop.length, 2); // 1 user custom + 1 agent-notices

  const agyJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.ok('my-existing-linter' in agyJson);
  assert.ok('agent-notices' in agyJson);

  const statusAfterInstall = getHooksStatus({ homeDir: fakeHome });
  assert.equal(statusAfterInstall.antigravity.installed, true);
  assert.equal(statusAfterInstall.claude.installed, true);
  assert.equal(statusAfterInstall.codex.installed, true);
  assert.equal(statusAfterInstall.cursor.installed, true);
  assert.equal(statusAfterInstall.tern.installed, true);
  assert.equal(statusAfterInstall['ego-lite'].installed, true);

  const ternLua = fs.readFileSync(statusAfterInstall.tern.configPath, 'utf8');
  assert.match(ternLua, /agent_state/);
  assert.match(ternLua, /agent_finished/);
  const egoCfg = fs.readFileSync(statusAfterInstall['ego-lite'].configPath, 'utf8');
  assert.match(egoCfg, /ego-lite/);

  // Uninstall leaves user's custom hooks untouched
  uninstallHooks(['all'], { homeDir: fakeHome, skipRuntimeReload: true, skipServiceControl: true });
  const statusAfterUninstall = getHooksStatus({ homeDir: fakeHome });
  assert.equal(statusAfterUninstall.antigravity.installed, false);
  assert.equal(statusAfterUninstall.claude.installed, false);
  assert.equal(statusAfterUninstall.codex.installed, false);
  assert.equal(statusAfterUninstall.cursor.installed, false);
  assert.equal(statusAfterUninstall.tern.installed, false);
  assert.equal(statusAfterUninstall['ego-lite'].installed, false);

  const agyAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.ok('my-existing-linter' in agyAfter);
  const claudeAfter = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeAfter.hooks.Stop.length, 1);
});

test('Tern adapter handles working/waiting_input/finished, dedupes external hooks, and sets pane focus', () => {
  // Terminal focus target infers Tern
  const termFocus = inferTerminalFocusTarget({ TERN_PANE: '601295421459' });
  assert.equal(termFocus.appName, 'Tern');
  assert.equal(termFocus.bundleId, 'so.stencil.tern');

  // Opening a brand-new Agent page in Tern (old: null/idle -> new: waiting_input) MUST stay silent
  const newPaneWaitNull = adaptHookEvent('tern', {
    event: 'agent_state',
    pane: '90001',
    old: null,
    new: 'waiting_input',
    cwd: '/Users/dev/demo-project',
    title: 'agy',
    command: 'omp',
  }, { installedHooks: {} });
  assert.equal(newPaneWaitNull.event, null);

  const newPaneWaitIdle = adaptHookEvent('tern', {
    event: 'agent_state',
    pane: '90001',
    old: 'idle',
    new: 'waiting_input',
    cwd: '/Users/dev/demo-project',
    command: 'omp',
  }, { installedHooks: {} });
  assert.equal(newPaneWaitIdle.event, null);

  // Closing an unused newly-opened Agent page (wasWorking: false) MUST stay silent
  const unusedClose = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '90001',
    result: 'closed',
    wasWorking: false,
  }, { installedHooks: {} });
  assert.equal(unusedClose.event, null);

  // working -> starts timer, silent
  const startRes = adaptHookEvent('tern', {
    event: 'agent_state',
    pane: '601295421459',
    old: 'idle',
    new: 'working',
    cwd: '/Users/dev/demo-project',
    title: '🃏 ANKI: 合并牌组',
    command: 'omp',
  }, { installedHooks: { claude: true, codex: false } });
  assert.equal(startRes.event, null);

  // waiting_input mid-turn (old: working) -> attention with pane focus
  const waitRes = adaptHookEvent('tern', {
    event: 'agent_state',
    pane: '601295421459',
    old: 'working',
    new: 'waiting_input',
    cwd: '/Users/dev/demo-project',
    title: '🃏 ANKI: 合并牌组',
    command: 'omp',
    lastMessage: '请确认是否执行数据库迁移？',
  }, { installedHooks: { claude: true, codex: false } });
  assert.equal(waitRes.event.agent, 'tern');
  assert.equal(waitRes.event.agentLabel, 'Tern · omp');
  assert.equal(waitRes.event.kind, 'attention');
  assert.equal(waitRes.event.focusTarget.bundleId, 'so.stencil.tern');
  assert.equal(waitRes.event.focusTarget.ternPane, '601295421459');
  assert.match(waitRes.event.assistantText, /数据库迁移/);

  // agent_finished done -> consumes timer
  const doneRes = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '601295421459',
    result: 'done',
    wasWorking: true,
    cwd: '/Users/dev/demo-project',
    title: '🃏 ANKI: 合并牌组',
    lastMessage: '两个牌组已合并完成。',
  }, { installedHooks: { claude: true, codex: false } });
  assert.equal(doneRes.event.kind, 'done');
  assert.equal(doneRes.event.project, 'demo-project');
  assert.equal(typeof doneRes.event.durationMs, 'number');

  // agent_finished failed -> error
  const failRes = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '601295421459',
    result: 'failed',
    wasWorking: true,
    cwd: '/Users/dev/demo-project',
  }, { installedHooks: {} });
  assert.equal(failRes.event.kind, 'error');

  // agent_finished closed -> canceled
  const closeRes = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '601295421459',
    result: 'closed',
    wasWorking: true,
  }, { installedHooks: {} });
  assert.equal(closeRes.event.canceled, true);

  // idle exited -> silent
  const idleExit = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '601295421459',
    result: 'exited',
    wasWorking: false,
  }, { installedHooks: {} });
  assert.equal(idleExit.event, null);

  // agy_cli & Claude ACP inside Tern skipped when native hooks are installed (eliminates double popups)
  const dupAgyCli = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '7000',
    result: 'done',
    command: 'agy',
  }, { installedHooks: { antigravity: true } });
  assert.equal(dupAgyCli.event, null);

  const dupClaude = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '7001',
    result: 'done',
    command: 'claude',
  }, { installedHooks: { claude: true } });
  assert.equal(dupClaude.event, null);

  // Allowed when dedupe explicitly disabled
  const allowClaude = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '7001',
    result: 'done',
    command: 'claude',
  }, { installedHooks: { claude: true }, config: { policy: { ternDedupeExternalAgents: false } } });
  assert.equal(allowClaude.event.agent, 'tern');
  assert.equal(allowClaude.event.agentLabel, 'Tern · Claude');

  // Session + custom Tab name disambiguates generic "agy" pane titles
  const namedTabDone = adaptHookEvent('tern', {
    event: 'agent_finished',
    pane: '1090921693208',
    result: 'done',
    wasWorking: true,
    cwd: '/Users/dev/notes-vault',
    title: 'agy',
    sessionName: 'nimble willow',
    tabName: 'vault-sync',
  }, { installedHooks: {} });
  assert.equal(namedTabDone.event.project, 'nimble willow › vault-sync');
  assert.match(namedTabDone.event.title, /「vault-sync」/);

  // Terminal focus target carries TERN_PANE and TERN_WINDOW_KEY for external CLI hooks
  const cliInTern = inferTerminalFocusTarget({ TERN_PANE: '1090921693208', TERN_WINDOW_KEY: 'win2' });
  assert.equal(cliInTern.ternPane, '1090921693208');
  assert.equal(cliInTern.ternWindow, 'win2');
});

test('Antigravity adapter distinguishes Antigravity 2.0 vs agy_cli and mutes blank new pages', () => {
  const fakeHome = path.join(tmpRoot, 'agy-surface-home');
  const appTranscript = path.join(fakeHome, '.gemini', 'antigravity', 'brain', 'conv-app-1', 'transcript.jsonl');
  const cliTranscript = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', 'conv-cli-1', 'transcript.jsonl');
  const blankTranscript = path.join(fakeHome, '.gemini', 'antigravity', 'brain', 'conv-blank-1', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(appTranscript), { recursive: true });
  fs.mkdirSync(path.dirname(cliTranscript), { recursive: true });
  fs.mkdirSync(path.dirname(blankTranscript), { recursive: true });

  fs.writeFileSync(
    appTranscript,
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Build desktop UI' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Desktop UI built.' }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    cliTranscript,
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Run CLI refactor' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'CLI refactor done.' }),
    ].join('\n') + '\n'
  );
  // Blank / newly opened page with no USER_INPUT entry
  fs.writeFileSync(blankTranscript, '');

  // 1. Blank new page SessionStart does NOT start timer & blank Stop emits null
  const sessStart = adaptHookEvent('antigravity', {
    hookEventName: 'SessionStart',
    conversationId: 'conv-blank-1',
    workspacePaths: ['/Users/dev/new-page'],
  }, { homeDir: fakeHome });
  assert.equal(sessStart.event, null);

  const blankStop = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'conv-blank-1',
    transcriptPath: blankTranscript,
    terminationReason: 'NO_TOOL_CALL',
  }, { homeDir: fakeHome });
  assert.equal(blankStop.event, null);

  // 2. Shared hook ("antigravity") automatically routes Antigravity 2.0 desktop session -> agent: "antigravity", label: "Antigravity 2.0"
  const appStop = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'conv-app-1',
    transcriptPath: appTranscript,
    workspacePaths: ['/Users/dev/desktop-proj'],
    terminationReason: 'NO_TOOL_CALL',
  }, { homeDir: fakeHome, env: { TERN_PANE: '9999' } });
  assert.equal(appStop.event.agent, 'antigravity');
  assert.equal(appStop.event.agentLabel, 'Antigravity 2.0');
  assert.equal(appStop.event.focusTarget.appName, 'Antigravity');
  assert.equal(appStop.event.focusTarget.bundleId, 'com.google.antigravity');

  // 3. PreInvocation (without transcriptPath) -> Stop (with antigravity-cli transcriptPath) preserves duration & routes to agy_cli + terminal focus
  adaptHookEvent('antigravity', {
    hookEventName: 'PreInvocation',
    conversationId: 'conv-cli-1',
    invocationNum: 1,
    workspacePaths: ['/Users/dev/cli-proj'],
  }, { homeDir: fakeHome });

  const cliStop = adaptHookEvent('antigravity', {
    hookEventName: 'Stop',
    conversationId: 'conv-cli-1',
    transcriptPath: cliTranscript,
    workspacePaths: ['/Users/dev/cli-proj'],
    terminationReason: 'NO_TOOL_CALL',
  }, { homeDir: fakeHome, env: { TERN_PANE: '8888', TERN_WINDOW_KEY: 'main' } });
  assert.equal(cliStop.event.agent, 'agy_cli');
  assert.equal(cliStop.event.agentLabel, 'agy_cli');
  assert.equal(typeof cliStop.event.durationMs, 'number');
  assert.equal(cliStop.event.focusTarget.appName, 'Tern');
  assert.equal(cliStop.event.focusTarget.ternPane, '8888');
  assert.equal(cliStop.event.assistantText, 'CLI refactor done.');

  // 4. Claude blank new page idle_prompt is also suppressed
  const ccBlankIdle = adaptHookEvent('claude', {
    hook_event_name: 'Notification',
    session_id: 'cc-fresh-page',
    notification_type: 'idle_prompt',
  });
  assert.equal(ccBlankIdle.event, null);
});

test('ego lite (ecolite) adapter infers login/verify handoff, suppresses default complete, and watcher dedupes dual-source takeover', () => {
  // 1. Login handoff: alias "ecolite", accurate Chinese login title, URL query stripped, underscore preserved
  const loginHandoff = adaptHookEvent('ecolite', {
    event: 'user_control_pending',
    spaceId: 11,
    browserInstanceId: 'browser-host:11677',
    spaceName: 'checkout_auth_flow',
    tabTitle: 'GitHub OAuth 登录',
    url: 'https://github.com/login/oauth/authorize?code=SECRET_CODE_123&token=XYZ',
    targetId: 'TARGET_ABC',
    cdpPort: 9333,
  });
  assert.equal(loginHandoff.event.agent, 'ego-lite');
  assert.equal(loginHandoff.event.kind, 'attention');
  assert.equal(loginHandoff.event.title, '请接管 ego lite 完成登录');
  assert.equal(loginHandoff.event.project, 'checkout_auth_flow');
  assert.equal(loginHandoff.event.focusTarget.bundleId, 'com.citrolabs.ego.lite');
  assert.equal(loginHandoff.event.focusTarget.egoTargetId, 'TARGET_ABC');
  assert.doesNotMatch(loginHandoff.event.message, /SECRET_CODE_123/);
  assert.match(loginHandoff.event.message, /github\.com/);

  // 2. CAPTCHA / 2FA verification handoff
  const verifyHandoff = adaptHookEvent('ego-lite', {
    event: 'hand_off',
    spaceId: 12,
    tabTitle: '安全验证 · 人机校验',
    url: 'https://example.com/turnstile-challenge',
    targetId: 'T_VERIFY',
  });
  assert.equal(verifyHandoff.event.title, '请接管 ego lite 完成验证');

  // 3. task_completed suppressed by default (focused on human takeover), enabled when opted in
  const doneDefault = adaptHookEvent('ego-lite', {
    event: 'task_completed',
    spaceId: 11,
    tabTitle: 'qwen38_flash_next_g4.ipynb - Colab',
    keptTabsCount: 1,
  }, { config: DEFAULT_CONFIG });
  assert.equal(doneDefault.event, null);

  const doneOptIn = adaptHookEvent('ego-lite', {
    event: 'task_completed',
    spaceId: 11,
    tabTitle: 'qwen38_flash_next_g4.ipynb - Colab',
    keptTabsCount: 1,
  }, { config: { policy: { egoLiteNotifyOnComplete: true } } });
  assert.equal(doneOptIn.event.kind, 'done');
  assert.match(doneOptIn.event.message, /qwen38_flash_next_g4\.ipynb/);

  // 4. Watcher filename parsing & dual-source (state file + listTaskSpaces ownership) dedupe
  const egoDir = path.join(tmpRoot, 'ego-state');
  fs.mkdirSync(egoDir, { recursive: true });
  assert.equal(parseEgoStateFilename('space-11@browser-host-11677.6.json').seq, 6);
  assert.equal(parseEgoStateFilename('random.json'), null);

  // Stale zombie space present at startup must NOT fire on baseline
  fs.writeFileSync(
    path.join(egoDir, 'space-1@browser-host-11677.3.json'),
    JSON.stringify({ initialized: true, userControlPending: true, pages: { p1: { targetId: 'OLD_T1' } }, retainedTargets: [] })
  );
  fs.writeFileSync(
    path.join(egoDir, 'space-11@browser-host-11677.6.json'),
    JSON.stringify({ initialized: true, userControlPending: false, pages: { p1: { targetId: 'T11' } }, retainedTargets: [] })
  );

  let browserAlive = true;
  const tracker = createEgoLiteStateTracker({
    removalConfirmMs: 500,
    isBrowserPidAlive: () => browserAlive,
  });
  const cdpTargets = new Map([
    ['T11', { id: 'T11', type: 'page', title: 'GitHub OAuth 登录', url: 'https://github.com/login', host: 'github.com' }],
    ['T12', { id: 'T12', type: 'page', title: 'Google 账号验证', url: 'https://accounts.google.com/signin/v2/challenge', host: 'accounts.google.com' }],
  ]);
  const spacesAgent = new Map([
    [11, { id: 11, name: 'checkout-auth-flow', ownership: 'agent', createdBy: 'agent', recentTabTitles: ['GitHub OAuth 登录'] }],
  ]);

  // Baseline scan emits nothing
  assert.equal(tracker.step(readEgoStateSnapshot(egoDir), { nowMs: 1000, cdpTargets, taskSpaces: spacesAgent }).length, 0);

  // Version roll .6 -> .7 with BOTH userControlPending: true AND ownership: agentDelegatedToUser -> emits ONCE with real spaceName
  fs.unlinkSync(path.join(egoDir, 'space-11@browser-host-11677.6.json'));
  fs.writeFileSync(
    path.join(egoDir, 'space-11@browser-host-11677.7.json'),
    JSON.stringify({ initialized: true, userControlPending: true, pages: { p1: { targetId: 'T11' } }, retainedTargets: [] })
  );
  const spacesDelegated = new Map([
    [11, { id: 11, name: 'checkout-auth-flow', ownership: 'agentDelegatedToUser', createdBy: 'agent', recentTabTitles: ['GitHub OAuth 登录'] }],
  ]);
  const handoffEvents = tracker.step(readEgoStateSnapshot(egoDir), { nowMs: 2000, cdpTargets, taskSpaces: spacesDelegated });
  assert.equal(handoffEvents.length, 1);
  assert.equal(handoffEvents[0].event, 'user_control_pending');
  assert.equal(handoffEvents[0].spaceName, 'checkout-auth-flow');
  assert.equal(handoffEvents[0].tabTitle, 'GitHub OAuth 登录');
  assert.equal(handoffEvents[0].targetId, 'T11');

  // Subsequent scan while still waiting must NOT duplicate
  assert.equal(tracker.step(readEgoStateSnapshot(egoDir), { nowMs: 3000, cdpTargets, taskSpaces: spacesDelegated }).length, 0);

  // Control returns to agent -> then second handOff for 2FA fires again!
  fs.unlinkSync(path.join(egoDir, 'space-11@browser-host-11677.7.json'));
  fs.writeFileSync(
    path.join(egoDir, 'space-11@browser-host-11677.8.json'),
    JSON.stringify({ initialized: true, userControlPending: false, pages: { p1: { targetId: 'T11' } }, retainedTargets: [] })
  );
  assert.equal(tracker.step(readEgoStateSnapshot(egoDir), { nowMs: 5000, cdpTargets, taskSpaces: spacesAgent }).length, 0);

  fs.unlinkSync(path.join(egoDir, 'space-11@browser-host-11677.8.json'));
  fs.writeFileSync(
    path.join(egoDir, 'space-11@browser-host-11677.9.json'),
    JSON.stringify({ initialized: true, userControlPending: true, pages: { p1: { targetId: 'T11' } }, retainedTargets: [] })
  );
  const secondHandoff = tracker.step(readEgoStateSnapshot(egoDir), { nowMs: 7000, cdpTargets, taskSpaces: spacesDelegated });
  assert.equal(secondHandoff.length, 1);
  assert.equal(secondHandoff[0].event, 'user_control_pending');

  // 5. Fallback ownership-only detection (no state file for space 20, browser directly sets agentDelegatedToUser)
  const spacesDirect = new Map([
    [11, { id: 11, name: 'checkout-auth-flow', ownership: 'agentDelegatedToUser', createdBy: 'agent', recentTabTitles: ['GitHub OAuth 登录'] }],
    [20, { id: 20, name: 'google-login-flow', ownership: 'agentDelegatedToUser', createdBy: 'agent', recentTabTitles: ['Google 账号验证'] }],
  ]);
  const directEvs = tracker.step(readEgoStateSnapshot(egoDir), { nowMs: 9000, cdpTargets, taskSpaces: spacesDirect });
  assert.equal(directEvs.length, 1);
  assert.equal(directEvs[0].event, 'user_control_pending');
  assert.equal(directEvs[0].spaceId, 20);
  assert.equal(directEvs[0].spaceName, 'google-login-flow');
  assert.equal(directEvs[0].targetId, 'T12');

  // 6. Browser exit does not emit false completion
  fs.unlinkSync(path.join(egoDir, 'space-11@browser-host-11677.9.json'));
  browserAlive = false;
  tracker.step(readEgoStateSnapshot(egoDir), { nowMs: 12000, cdpTargets, taskSpaces: null });
  assert.equal(tracker.step(readEgoStateSnapshot(egoDir), { nowMs: 13000, cdpTargets, taskSpaces: null }).length, 0);
});

test('CLI hook responds immediately with valid Antigravity Stop JSON', () => {
  const start = Date.now();
  const res = spawnSync(process.execPath, [CLI_PATH, 'hook', 'antigravity', '--event', 'Stop'], {
    input: JSON.stringify({
      conversationId: 'cli-e2e-1',
      workspacePaths: ['/tmp/e2e-project'],
      terminationReason: 'USER_CANCELED', // silent so test doesn't pop up a window
    }),
    env: { ...process.env, AGENT_NOTICES_HOME: process.env.AGENT_NOTICES_HOME },
    encoding: 'utf8',
  });
  const elapsed = Date.now() - start;
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { decision: 'stop' });
  assert.ok(elapsed < 1500, `Expected fast non-blocking hook response, got ${elapsed}ms`);

  const ternRes = spawnSync(process.execPath, [CLI_PATH, 'hook', 'tern', '--event', 'agent_finished'], {
    input: JSON.stringify({
      pane: '601295421459',
      result: 'closed',
      cwd: '/tmp/tern-demo',
    }),
    env: { ...process.env, AGENT_NOTICES_HOME: process.env.AGENT_NOTICES_HOME },
    encoding: 'utf8',
  });
  assert.equal(ternRes.status, 0);
  assert.deepEqual(JSON.parse(ternRes.stdout.trim()), {});

  const egoRes = spawnSync(process.execPath, [CLI_PATH, 'hook', 'ecolite', '--event', 'task_started'], {
    input: JSON.stringify({
      spaceId: 99,
      browserInstanceId: 'browser-host:1234',
      tabTitle: 'Demo Page',
    }),
    env: { ...process.env, AGENT_NOTICES_HOME: process.env.AGENT_NOTICES_HOME },
    encoding: 'utf8',
  });
  assert.equal(egoRes.status, 0);
  assert.deepEqual(JSON.parse(egoRes.stdout.trim()), {});
});

test('Web UI server serves HTML and state/config APIs on ephemeral port', async () => {
  const server = createUiServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const htmlResp = await fetch(`${base}/`);
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    assert.match(html, /AgentNotices/);
    assert.match(html, /mock-stage/);
    assert.match(html, /cfg-sound-volume/);
    assert.match(html, /recent-feed/);

    const headResp = await fetch(`${base}/`, { method: 'HEAD' });
    assert.equal(headResp.status, 200);

    const stateResp = await fetch(`${base}/api/state`);
    assert.equal(stateResp.status, 200);
    const st = await stateResp.json();
    assert.ok(st.config && st.hooks && st.stats);
    assert.equal(typeof st.menubarRunning, 'boolean');
    assert.equal(typeof st.stats.total, 'number');
    assert.ok(Array.isArray(st.recentHistory));

    const putResp = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ popup: { style: 'banner' } }),
    });
    const putData = await putResp.json();
    assert.equal(putData.ok, true);
    assert.equal(putData.config.popup.style, 'banner');

    // Config import merges valid JSON and rejects non-object payloads
    const badImport = await fetch(`${base}/api/config/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(['not-an-object']),
    });
    assert.equal(badImport.status, 400);

    const goodImport = await fetch(`${base}/api/config/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sound: { volume: 0.55 } }),
    });
    const goodImportData = await goodImport.json();
    assert.equal(goodImportData.ok, true);
    assert.equal(goodImportData.config.sound.volume, 0.55);

    // SSE endpoint returns text/event-stream ready frame cleanly
    const sseCtrl = new AbortController();
    const sseResp = await fetch(`${base}/api/events`, { signal: sseCtrl.signal });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseResp.body.getReader();
    const firstChunk = await reader.read();
    const firstText = new TextDecoder().decode(firstChunk.value || new Uint8Array());
    assert.match(firstText, /event: ready/);
    sseCtrl.abort();

    // History search query & unreadOnly filter
    appendHistory({ id: 'ui-h1', agent: 'tern', kind: 'done', title: '部署完成', message: 'Tern 专属搜索关键字xyz', project: 'panel-demo' });
    const searchResp = await fetch(`${base}/api/history?q=关键字xyz&unreadOnly=1`);
    assert.equal(searchResp.status, 200);
    const searchData = await searchResp.json();
    assert.equal(searchData.items.length, 1);
    assert.equal(searchData.items[0].id, 'ui-h1');

    // Reset config restores defaults
    const resetResp = await fetch(`${base}/api/config/reset`, { method: 'POST' });
    const resetData = await resetResp.json();
    assert.equal(resetData.ok, true);
    assert.equal(resetData.config.popup.style, 'card');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
