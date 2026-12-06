import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { consumeTurnDuration, markTurnStart, markTurnWaitingBackground } from '../store.mjs';
import {
  extractLastAssistantText,
  hasAntigravityUserTurn,
  isAntigravitySubagentTranscript,
} from '../summary.mjs';

const EXPLICIT_CLI_NAMES = new Set(['agy', 'agy_cli', 'agy-cli', 'agycli', 'antigravity-cli']);
const EXPLICIT_APP_NAMES = new Set([
  'antigravity2',
  'antigravity2.0',
  'antigravity-2.0',
  'antigravity_2.0',
  'antigravity-app',
]);

/**
 * 区分终端版 agy_cli（~/.gemini/antigravity-cli）与桌面版 Antigravity 2.0（~/.gemini/antigravity）。
 * 两者共用 ~/.gemini/config/hooks.json，通过显式别名、transcriptPath、brain 会话目录或 CLI 环境变量精准分流。
 */
export function resolveAntigravitySurface(
  payload,
  { agentName = '', env = process.env, homeDir = os.homedir() } = {}
) {
  const rawName = String(agentName || '').trim().toLowerCase();
  const surfaceHint = String(payload?.surface || payload?.clientSurface || '').trim().toLowerCase();
  const transcript = String(payload?.transcriptPath || '');
  const convId = String(payload?.conversationId || '').trim();

  let isCli = null;

  if (EXPLICIT_CLI_NAMES.has(rawName) || surfaceHint === 'cli') {
    isCli = true;
  } else if (EXPLICIT_APP_NAMES.has(rawName) || surfaceHint === 'app' || surfaceHint === 'desktop') {
    isCli = false;
  } else if (/[/\\]antigravity-cli([/\\]|$)/i.test(transcript)) {
    isCli = true;
  } else if (/[/\\]\.gemini[/\\]antigravity([/\\]|$)/i.test(transcript)) {
    isCli = false;
  } else if (convId && convId !== 'default') {
    const cliBrain = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', convId);
    const appBrain = path.join(homeDir, '.gemini', 'antigravity', 'brain', convId);
    if (fs.existsSync(cliBrain)) {
      isCli = true;
    } else if (fs.existsSync(appBrain)) {
      isCli = false;
    }
  }

  if (isCli === null) {
    if (env?.AGY_CLI === '1' || env?.ANTIGRAVITY_CLI === '1') {
      isCli = true;
    } else {
      isCli = false;
    }
  }

  return isCli
    ? { agent: 'agy_cli', agentLabel: 'agy_cli', isCli: true }
    : { agent: 'antigravity', agentLabel: 'Antigravity 2.0', isCli: false };
}

export function inferTerminalFocusTarget(env = process.env, fallback = { appName: 'Terminal', bundleId: 'com.apple.Terminal' }) {
  const term = String(env.TERM_PROGRAM || '').toLowerCase();
  if (env.CURSOR_TRACE_ID || term.includes('cursor')) {
    return { appName: 'Cursor', bundleId: 'com.todesktop.230313mzl4w4u92' };
  }
  if (term.includes('vscode') || env.VSCODE_IPC_HOOK_CLI) {
    return { appName: 'Visual Studio Code', bundleId: 'com.microsoft.VSCode' };
  }
  if (term.includes('tern') || env.TERN_PANE || env.TERN_WINDOW_KEY) {
    const out = { appName: 'Tern', bundleId: 'so.stencil.tern' };
    if (env.TERN_PANE) out.ternPane = String(env.TERN_PANE).trim();
    if (env.TERN_WINDOW_KEY) out.ternWindow = String(env.TERN_WINDOW_KEY).trim();
    return out;
  }
  if (term.includes('iterm')) {
    return { appName: 'iTerm', bundleId: 'com.googlecode.iterm2' };
  }
  if (term.includes('ghostty') || env.GHOSTTY_RESOURCES_DIR) {
    return { appName: 'Ghostty', bundleId: 'com.mitchellh.ghostty' };
  }
  if (term.includes('warp')) {
    return { appName: 'Warp', bundleId: 'dev.warp.Warp-Stable' };
  }
  if (term.includes('wezterm')) {
    return { appName: 'WezTerm', bundleId: 'com.github.wez.wezterm' };
  }
  if (term.includes('kitty') || env.KITTY_WINDOW_ID) {
    return { appName: 'kitty', bundleId: 'net.kovidgoyal.kitty' };
  }
  if (term.includes('apple_terminal')) {
    return { appName: 'Terminal', bundleId: 'com.apple.Terminal' };
  }
  return fallback;
}

export function resolveProjectName(cwd, workspacePaths) {
  const candidate =
    (Array.isArray(workspacePaths) && workspacePaths.length > 0 && workspacePaths[0]) ||
    cwd ||
    '';
  if (!candidate) return 'Workspace';
  const base = path.basename(candidate.replace(/\/+$/, ''));
  return base || candidate;
}

/**
 * Native adapter for Google Antigravity (~/.gemini/config/hooks.json).
 * Strictly follows Antigravity's protojson camelCase stdin/stdout contract,
 * automatically distinguishing Antigravity 2.0 desktop app from agy_cli terminal sessions.
 */
export function handleAntigravityHook(
  payload,
  { eventOverride = null, agentName = '', env = process.env, config = null, homeDir = os.homedir() } = {}
) {
  const hookEvent = eventOverride || payload?.hookEventName || 'Stop';
  const conversationId = payload?.conversationId || 'default';
  const sessionKey = `antigravity:${conversationId}`;
  const cwd = payload?.cwd || (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : '') || '';
  const project = resolveProjectName(cwd, payload?.workspacePaths);
  const surface = resolveAntigravitySurface(payload, { agentName, env, homeDir });

  if (hookEvent === 'SessionStart') {
    // 打开新 Agent 页面时静默返回，且不提前启动计时器（计时在真正开始执行的 PreInvocation 启动）
    return { stdout: {}, event: null };
  }

  if (hookEvent === 'PreInvocation') {
    const isFirst = Number(payload?.invocationNum) === 1;
    markTurnStart(sessionKey, { reset: isFirst, metadata: { project, cwd, agent: surface.agent } });
    return { stdout: {}, event: null };
  }

  if (hookEvent === 'PostToolUse') {
    // Only notify immediately on tool error if explicitly wired to PostToolUse
    if (payload?.error) {
      return {
        stdout: {},
        event: {
          id: `agy_${crypto.randomBytes(6).toString('hex')}`,
          timestamp: new Date().toISOString(),
          agent: surface.agent,
          agentLabel: surface.agentLabel,
          kind: 'error',
          title: `工具调用失败：${payload?.toolCall?.name || 'Tool'}`,
          userPrompt: payload?.lastUserInput || '',
          assistantText: '',
          errorText: String(payload.error),
          project,
          cwd,
          conversationId,
          durationMs: null,
          reason: 'TOOL_ERROR',
          canceled: false,
          focusTarget: buildAntigravityFocusTarget(surface.isCli, project, env),
          meta: { modelName: payload?.modelName || '', surface: surface.isCli ? 'cli' : 'app' },
        },
      };
    }
    return { stdout: {}, event: null };
  }

  if (hookEvent === 'Stop') {
    const reason = String(payload?.terminationReason || 'NO_TOOL_CALL');
    const errorText = payload?.error ? String(payload.error) : '';
    const canceled = reason === 'USER_CANCELED';
    const isSubagent = Boolean(
      payload?.isSubagent ||
      payload?.parentConversationId ||
      isAntigravitySubagentTranscript(payload?.transcriptPath)
    );
    const waitingBackground = payload?.fullyIdle === false;

    // 过滤刚打开的新空白 Agent 页面或尚未产生任何用户输入的初始化空 Stop（子代理保留 isSubagent 标记交由策略层处理）
    const hasExplicitTranscript = Boolean(payload?.transcriptPath && String(payload.transcriptPath).trim());
    if (!errorText && reason !== 'ERROR' && !isSubagent) {
      const noUserTurnInTranscript =
        hasExplicitTranscript &&
        !payload?.lastUserInput &&
        !hasAntigravityUserTurn(payload.transcriptPath);
      const isZeroInitTurn =
        !hasExplicitTranscript &&
        !payload?.lastUserInput &&
        payload?.invocationNum === 0;
      if (noUserTurnInTranscript || isZeroInitTurn) {
        consumeTurnDuration(sessionKey);
        return { stdout: { decision: 'stop' }, event: null };
      }
    }

    let kind = 'done';
    let title = '会话任务已完成';

    if (canceled) {
      kind = 'info';
      title = '任务已手动取消';
    } else if (reason === 'ERROR' || errorText) {
      kind = 'error';
      title = '任务执行出错';
    } else if (
      reason === 'MAX_INVOCATIONS' ||
      reason === 'MAX_FORCED_INVOCATIONS' ||
      reason === 'MAX_TOKEN_BUDGET_EXCEEDED' ||
      reason === 'TERMINAL_CUSTOM_HOOK'
    ) {
      kind = 'attention';
      title = '任务触发限制，需要人工查看';
    } else if (waitingBackground) {
      kind = 'done';
      title = '主回合已完成（仍有后台任务）';
    }

    // Preserve the turn timer if we are only pausing to wait for background subagents/tasks
    const isUrgent = kind === 'error' || kind === 'attention';
    let durationMs = null;
    if (waitingBackground && !isUrgent && !isSubagent && config?.policy?.waitForFullyIdle !== false) {
      markTurnWaitingBackground(sessionKey);
    } else {
      durationMs = consumeTurnDuration(sessionKey);
    }

    const readTranscript = config?.summary?.readTranscript !== false;
    const assistantText =
      readTranscript && payload?.transcriptPath
        ? extractLastAssistantText(payload.transcriptPath)
        : '';

    return {
      stdout: { decision: 'stop' },
      event: {
        id: `agy_${crypto.randomBytes(6).toString('hex')}`,
        timestamp: new Date().toISOString(),
        agent: surface.agent,
        agentLabel: surface.agentLabel,
        kind,
        title,
        userPrompt: payload?.lastUserInput || '',
        assistantText,
        errorText,
        project,
        cwd,
        conversationId,
        durationMs,
        reason,
        canceled,
        isSubagent,
        waitingBackground,
        focusTarget: buildAntigravityFocusTarget(surface.isCli, project, env),
        meta: {
          modelName: payload?.modelName || '',
          fullyIdle: payload?.fullyIdle ?? true,
          isSubagent,
          surface: surface.isCli ? 'cli' : 'app',
        },
      },
    };
  }

  return { stdout: {}, event: null };
}

function buildAntigravityFocusTarget(isCli, project, env) {
  if (isCli) {
    const base = inferTerminalFocusTarget(env, { appName: 'Terminal', bundleId: 'com.apple.Terminal' });
    return { ...base, windowHint: project };
  }
  return {
    appName: 'Antigravity',
    bundleId: 'com.google.antigravity',
    windowHint: project,
  };
}
