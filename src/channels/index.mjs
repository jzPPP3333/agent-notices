import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { appendHistory, checkAndRecordDedupe } from '../store.mjs';
import { buildEventSummary } from '../summary.mjs';
import { evaluatePolicy } from '../policy.mjs';
import { getFrontmostApp, inspectTernPane, isSameFocusTarget } from './focus.mjs';
import { showDesktopPopup } from './popup.mjs';
import { playNotificationSound, speakNotification } from './sound.mjs';
import { sendSystemNotification } from './system.mjs';
import { dispatchWebhooks } from './webhook.mjs';

const GENERIC_PANE_TITLES = new Set([
  'zsh', '-zsh', '/bin/zsh', 'bash', '-bash', '/bin/bash', 'fish', 'sh',
  'agy', 'omp', 'omp-agy', 'claude', 'codex', 'copilot', 'opencode', 'node',
]);

function syncExternalTernRadarSignal(event) {
  const paneId = String(event?.focusTarget?.ternPane || '').trim();
  if (!paneId || event.agent === 'tern' || event.canceled || event.isSubagent) return;
  try {
    const baseDir = process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'Tern', 'plugin-data', 'session-radar')
      : path.join(os.homedir(), '.config', 'tern', 'plugin-data', 'session-radar');
    fs.mkdirSync(baseDir, { recursive: true });
    const inboxPath = path.join(baseDir, 'external-inbox.json');
    let items = [];
    if (fs.existsSync(inboxPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(inboxPath, 'utf8'));
        if (Array.isArray(parsed?.items)) items = parsed.items;
      } catch {
        items = [];
      }
    }
    items.push({
      id: String(event.id || `${event.agent}_${Date.now()}`),
      pane: paneId,
      kind: event.kind || 'done',
      durationMs: typeof event.durationMs === 'number' ? event.durationMs : null,
      agentLabel: String(event.agentLabel || event.agent || ''),
      summary: String(event.message || '').slice(0, 160),
      ts: Date.now(),
    });
    if (items.length > 24) items = items.slice(-24);
    const tmpPath = `${inboxPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ items }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, inboxPath);
  } catch {
    // non-fatal best-effort bridge
  }
}

/**
 * Full notification pipeline: summarize -> dedupe -> focus check -> policy -> history -> fan-out channels.
 */
export async function dispatchNotification(rawEvent, { config = null, force = false, popupOverrides = null, recordHistory = true } = {}) {
  const cfg = config || loadConfig();
  const event = { ...rawEvent };

  // Build concise summary if message wasn't pre-populated
  if (!event.message) {
    event.message = await buildEventSummary({
      userPrompt: event.userPrompt,
      assistantText: event.assistantText,
      errorText: event.errorText,
      config: cfg,
    });
  }

  // Deduplicate rapid duplicate fires from the same session
  if (!force) {
    const dedupeKey = `${event.agent}:${event.conversationId || 'default'}:${event.kind}:${event.reason || ''}`;
    const windowMs = Number(cfg.policy?.dedupeWindowMs ?? 3000);
    if (checkAndRecordDedupe(dedupeKey, windowMs)) {
      return { delivered: false, reason: 'deduped', event };
    }
  }

  // Enrich Tern session/tab identity & precise pane-level focus state when running inside a Tern pane
  if (event.focusTarget?.ternPane) {
    const paneMeta = await inspectTernPane(event.focusTarget.ternPane, event.focusTarget.ternWindow);
    if (paneMeta) {
      event.focusTarget = {
        ...event.focusTarget,
        ternPaneIsActive: paneMeta.isActiveFocused,
      };
      if (event.agent !== 'tern') {
        const cleanTitle = paneMeta.paneTitle;
        const isGeneric = !cleanTitle || GENERIC_PANE_TITLES.has(cleanTitle.toLowerCase());
        const leafLabel = paneMeta.tabName || (!isGeneric ? cleanTitle : event.project || 'Tern');
        if (paneMeta.sessionName && leafLabel) {
          event.project = `${paneMeta.sessionName} › ${leafLabel}`;
        } else if (leafLabel) {
          event.project = leafLabel;
        }
        if (leafLabel && event.title && !event.title.includes('「')) {
          event.title = `「${leafLabel}」${event.title}`;
        }
      }
    }
    if (!force) {
      syncExternalTernRadarSignal(event);
    }
  }

  // Optional frontmost app detection
  let targetIsFocused = false;
  if (!force && cfg.policy?.whenTargetFocused && cfg.policy.whenTargetFocused !== 'never') {
    const frontmost = await getFrontmostApp();
    targetIsFocused = isSameFocusTarget(frontmost, event.focusTarget);
  }

  const plan = evaluatePolicy(event, cfg, { targetIsFocused, force });

  if (popupOverrides && plan.channels.popup) {
    plan.channels.popup = { ...plan.channels.popup, ...popupOverrides };
  }

  if (!plan.shouldNotify) {
    return { delivered: false, reason: plan.reason, tier: plan.tier, event };
  }

  if (recordHistory) {
    appendHistory({
      id: event.id,
      timestamp: event.timestamp || new Date().toISOString(),
      agent: event.agent,
      agentLabel: event.agentLabel || event.agent,
      kind: event.kind,
      tier: plan.tier,
      title: event.title,
      message: event.message,
      project: event.project,
      cwd: event.cwd,
      durationMs: event.durationMs ?? null,
      reason: event.reason || '',
      focusTarget: event.focusTarget || null,
    });
  }

  const channelResults = {};
  const tasks = [];

  if (plan.channels.popup?.enabled) {
    tasks.push(
      showDesktopPopup(event, plan.channels.popup).then((r) => {
        channelResults.popup = r;
      })
    );
  }

  if (plan.channels.system) {
    tasks.push(
      sendSystemNotification(event).then((r) => {
        channelResults.system = r;
      })
    );
  }

  if (plan.channels.sound) {
    channelResults.sound = playNotificationSound(event, cfg.sound);
  }

  if (plan.channels.tts) {
    channelResults.tts = speakNotification(event, cfg.tts);
  }

  if (plan.channels.webhooks) {
    tasks.push(
      dispatchWebhooks(event, cfg.webhooks).then((r) => {
        channelResults.webhooks = r;
      })
    );
  }

  await Promise.allSettled(tasks);

  return {
    delivered: true,
    tier: plan.tier,
    reason: plan.reason,
    event,
    channels: channelResults,
  };
}
