import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consumeTurnDuration, hasActiveTurn, markTurnStart } from '../store.mjs';
import { resolveProjectName } from './antigravity.mjs';

const HOOK_MARKER = 'agent-notices';

export function normalizeTernPaneId(rawPane) {
  if (rawPane === null || rawPane === undefined || rawPane === '') return '';
  if (typeof rawPane === 'number' && Number.isFinite(rawPane)) {
    return String(Math.trunc(rawPane));
  }
  return String(rawPane).trim();
}

export function normalizeTernAgentCommand(command, program = '') {
  const raw = String(command || program || '').trim();
  if (!raw) return 'omp';
  const firstToken = raw.split(/\s+/)[0] || raw;
  const base = path.basename(firstToken).toLowerCase();
  if (base === 'zsh' || base === 'bash' || base === 'fish' || base === 'sh') {
    return 'omp';
  }
  return base || 'omp';
}

export function formatTernAgentLabel(agentCommand) {
  const cmd = String(agentCommand || '').trim().toLowerCase();
  if (!cmd || cmd === 'omp') return 'Tern · omp';
  if (cmd === 'agy' || cmd === 'agy-cli' || cmd === 'agy_cli' || cmd === 'antigravity') return 'Tern · agy_cli';
  if (cmd === 'claude' || cmd === 'claude-code') return 'Tern · Claude';
  if (cmd === 'codex') return 'Tern · Codex';
  if (cmd === 'copilot') return 'Tern · Copilot';
  return `Tern · ${cmd}`;
}

function detectExternalHookInstalled(agentName, homeDir = os.homedir()) {
  try {
    if (agentName === 'antigravity') {
      const p = path.join(homeDir, '.gemini', 'config', 'hooks.json');
      if (!fs.existsSync(p)) return false;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return Boolean(parsed?.[HOOK_MARKER] && parsed[HOOK_MARKER].enabled !== false);
    }
    if (agentName === 'claude') {
      const p = path.join(homeDir, '.claude', 'settings.json');
      if (!fs.existsSync(p)) return false;
      const raw = fs.readFileSync(p, 'utf8');
      return raw.includes(HOOK_MARKER);
    }
    if (agentName === 'codex') {
      const p = path.join(homeDir, '.codex', 'config.toml');
      if (!fs.existsSync(p)) return false;
      const raw = fs.readFileSync(p, 'utf8');
      return /^\s*notify\s*=.*agent-notices/m.test(raw);
    }
  } catch {
    return false;
  }
  return false;
}

function shouldSkipDuplicateExternalAgent(agentCommand, { config = null, installedHooks = null, homeDir = os.homedir() } = {}) {
  if (config?.policy?.ternDedupeExternalAgents === false) return false;

  let externalKey = null;
  if (agentCommand === 'agy' || agentCommand === 'agy-cli' || agentCommand === 'agy_cli' || agentCommand === 'antigravity') {
    externalKey = 'antigravity';
  } else if (agentCommand === 'claude' || agentCommand === 'claude-code') {
    externalKey = 'claude';
  } else if (agentCommand === 'codex') {
    externalKey = 'codex';
  }
  if (!externalKey) return false;

  if (installedHooks && typeof installedHooks === 'object') {
    if (externalKey === 'antigravity') {
      return Boolean(installedHooks.antigravity || installedHooks.agy_cli);
    }
    return Boolean(installedHooks[externalKey]);
  }
  return detectExternalHookInstalled(externalKey, homeDir);
}

const GENERIC_TERN_TITLES = new Set([
  'zsh', '-zsh', '/bin/zsh', 'bash', '-bash', '/bin/bash', 'fish', 'sh',
  'agy', 'omp', 'omp-agy', 'claude', 'codex', 'copilot', 'opencode', 'node',
]);

function isGenericTernTitle(title) {
  const clean = String(title || '').trim().toLowerCase();
  return !clean || GENERIC_TERN_TITLES.has(clean);
}

function clipShort(str, maxLen = 28) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function resolveTernProject(cwd, title, { sessionName = '', tabName = '' } = {}) {
  const cleanSess = String(sessionName || '').trim();
  const cleanTab = String(tabName || '').trim();
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  const baseDir = cwd && String(cwd).trim() ? resolveProjectName(String(cwd).trim()) : '';

  if (cleanSess || cleanTab) {
    const leaf = cleanTab
      ? cleanTab
      : !isGenericTernTitle(cleanTitle)
        ? clipShort(cleanTitle, 26)
        : baseDir || 'Tern';
    return cleanSess ? `${cleanSess} › ${leaf}` : leaf;
  }

  if (baseDir) return baseDir;
  if (cleanTitle) return clipShort(cleanTitle, 28);
  return 'Tern';
}

function resolveTernDisplayTarget({ tabName = '', title = '', sessionName = '', project = '' } = {}) {
  const cleanTab = String(tabName || '').trim();
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  const cleanSess = String(sessionName || '').trim();
  if (cleanTab) {
    return !isGenericTernTitle(cleanTitle) && cleanTitle !== cleanTab
      ? `${cleanTab} · ${clipShort(cleanTitle, 20)}`
      : cleanTab;
  }
  if (!isGenericTernTitle(cleanTitle)) return clipShort(cleanTitle, 26);
  if (cleanSess && project && !project.includes('›')) return `${cleanSess} › ${project}`;
  return '';
}

function buildTernFocusTarget({ paneId, windowKey, title, tabName, project }) {
  return {
    appName: 'Tern',
    bundleId: 'so.stencil.tern',
    windowHint: String(tabName || title || project || '').trim(),
    ternPane: paneId,
    ternWindow: String(windowKey || '').trim(),
  };
}

/**
 * Tern 原生窗口插件适配器（监听 agent_state / agent_finished 事件）。
 * 支持 omp 与 ACP Agent，自动防与 Claude/Codex 原生 Hook 重复，并携带 Session/Tab 与 pane ID 精准切回。
 */
export function handleTernHook(
  payload,
  { eventOverride = null, config = null, installedHooks = null, homeDir = os.homedir() } = {}
) {
  const hookEvent = String(eventOverride || payload?.event || payload?.hookEventName || 'agent_finished');
  const paneId = normalizeTernPaneId(payload?.pane ?? payload?.paneId);
  const conversationId = paneId ? `pane:${paneId}` : String(payload?.conversationId || payload?.sessionId || 'default');
  const sessionKey = `tern:${conversationId}`;

  const cwd = String(payload?.cwd || '').trim();
  const title = String(payload?.title || '').trim();
  const sessionName = String(payload?.sessionName || '').trim();
  const tabName = String(payload?.tabName || '').trim();
  const model = String(payload?.model || '').trim();
  const windowKey = String(payload?.windowKey || payload?.window || '').trim();
  const agentCommand = normalizeTernAgentCommand(payload?.command, payload?.program);
  const agentLabel = formatTernAgentLabel(agentCommand);
  const project = resolveTernProject(cwd, title, { sessionName, tabName });
  const displayTarget = resolveTernDisplayTarget({ tabName, title, sessionName, project });
  const lastMessage = String(payload?.lastMessage ?? payload?.last_message ?? '').trim();
  const focusTarget = buildTernFocusTarget({ paneId, windowKey, title, tabName, project });

  if (shouldSkipDuplicateExternalAgent(agentCommand, { config, installedHooks, homeDir })) {
    return { stdout: {}, event: null };
  }

  if (hookEvent === 'agent_state') {
    const nextState = String(payload?.new ?? payload?.state ?? '').trim();
    const oldState = String(payload?.old ?? '').trim();

    if (nextState === 'working') {
      if (oldState !== 'working') {
        markTurnStart(sessionKey, {
          reset: true,
          metadata: { project, cwd, title, sessionName, tabName, model, command: agentCommand, paneId },
        });
      }
      return { stdout: {}, event: null };
    }

    // 仅当正在执行任务（working）中途暂停等待输入或审批时通知；刚打开新 Agent 页面（old 为空/idle）一律静默
    if (nextState === 'waiting_input' && (oldState === 'working' || hasActiveTurn(sessionKey))) {
      const targetName = displayTarget || title;
      const fallbackText = targetName
        ? `会话「${targetName}」正在等待你的输入或授权确认。`
        : 'Tern 中的 Agent 正在等待你的输入或授权确认。';

      return {
        stdout: {},
        event: {
          id: `trn_${crypto.randomBytes(6).toString('hex')}`,
          timestamp: new Date().toISOString(),
          agent: 'tern',
          agentLabel,
          kind: 'attention',
          title: displayTarget ? `「${displayTarget}」等待输入或审批` : '等待你的输入或审批',
          userPrompt: '',
          assistantText: lastMessage || fallbackText,
          errorText: '',
          project,
          cwd,
          conversationId,
          durationMs: null,
          reason: 'waiting_input',
          canceled: false,
          isSubagent: false,
          waitingBackground: false,
          focusTarget,
          meta: { paneId, model, command: agentCommand, title, sessionName, tabName },
        },
      };
    }

    return { stdout: {}, event: null };
  }

  if (hookEvent === 'agent_finished') {
    const result = String(payload?.result || 'done').trim().toLowerCase();
    const wasWorking = payload?.wasWorking !== false;
    const rawDuration = typeof payload?.durationMs === 'number' && Number.isFinite(payload.durationMs)
      ? payload.durationMs
      : null;

    // 新打开未执行过任务的空白窗格在关闭或空闲退出时一律静默
    if ((result === 'exited' || result === 'closed') && !wasWorking && !payload?.error) {
      consumeTurnDuration(sessionKey);
      return { stdout: {}, event: null };
    }

    if (result === 'closed') {
      consumeTurnDuration(sessionKey);
      return {
        stdout: {},
        event: {
          id: `trn_${crypto.randomBytes(6).toString('hex')}`,
          timestamp: new Date().toISOString(),
          agent: 'tern',
          agentLabel,
          kind: 'info',
          title: 'Agent 窗格已关闭',
          userPrompt: '',
          assistantText: lastMessage || '',
          errorText: '',
          project,
          cwd,
          conversationId,
          durationMs: null,
          reason: 'closed',
          canceled: true,
          isSubagent: false,
          waitingBackground: false,
          focusTarget,
          meta: { paneId, model, command: agentCommand, title, sessionName, tabName },
        },
      };
    }

    const trackedDuration = consumeTurnDuration(sessionKey);
    const durationMs = trackedDuration ?? rawDuration;

    let kind = 'done';
    let eventTitle = displayTarget ? `「${displayTarget}」任务已完成` : '会话任务已完成';
    let errorText = String(payload?.error || '').trim();
    const targetName = displayTarget || title;

    if (result === 'failed' || errorText) {
      kind = 'error';
      eventTitle = displayTarget ? `「${displayTarget}」执行出错` : 'Agent 任务执行出错';
      if (!errorText) errorText = targetName ? `会话「${targetName}」中的 Agent 执行失败。` : 'Tern Agent 回合执行失败。';
    } else if (result === 'exited') {
      kind = 'info';
      eventTitle = displayTarget ? `「${displayTarget}」会话已结束` : 'Agent 会话已结束';
    }

    const fallbackDoneText = targetName
      ? `会话「${targetName}」回合已完成，点击可精准切回原标签页。`
      : 'Tern 中的 Agent 已完成当前回合。';

    return {
      stdout: {},
      event: {
        id: `trn_${crypto.randomBytes(6).toString('hex')}`,
        timestamp: new Date().toISOString(),
        agent: 'tern',
        agentLabel,
        kind,
        title: eventTitle,
        userPrompt: '',
        assistantText: lastMessage || (kind === 'error' ? '' : fallbackDoneText),
        errorText,
        project,
        cwd,
        conversationId,
        durationMs,
        reason: result,
        canceled: false,
        isSubagent: false,
        waitingBackground: false,
        focusTarget,
        meta: { paneId, model, command: agentCommand, title, sessionName, tabName },
      },
    };
  }

  return { stdout: {}, event: null };
}
