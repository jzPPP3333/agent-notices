import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONFIG,
  ensureDataDir,
  getConfigPath,
  getDataDir,
  isDndActive,
  loadConfig,
  saveConfig,
  setDnd,
} from '../config.mjs';
import {
  clearHistory,
  getUnreadCount,
  markAllRead,
  readHistory,
} from '../store.mjs';
import { getHooksStatus, installHooks, uninstallHooks } from '../hooks-installer.mjs';
import { inferTerminalFocusTarget } from '../adapters/antigravity.mjs';
import { normalizeAgentAlias } from '../adapters/index.mjs';
import { dispatchNotification } from '../channels/index.mjs';
import { sendSingleWebhook } from '../channels/webhook.mjs';
import {
  listMacSystemSounds,
  playNotificationSound,
  speakNotification,
} from '../channels/sound.mjs';
import { focusApp } from '../channels/focus.mjs';
import { CLI_ENTRY, hasNativeMacPopup, MACOS_MENUBAR_BIN } from '../channels/popup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, 'public', 'index.html');

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function openUrlInBrowser(url) {
  if (process.platform === 'darwin') {
    const c = spawn('/usr/bin/open', [url], { detached: true, stdio: 'ignore' });
    c.unref();
  } else if (process.platform === 'linux') {
    const c = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
  } else if (process.platform === 'win32') {
    const c = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
    c.unref();
  }
}

/**
 * 检测 macOS 菜单栏常驻助手是否已在运行，避免 UI 状态误判
 */
function isMenuBarRunning() {
  if (process.platform !== 'darwin') return false;
  try {
    const res = spawnSync('/usr/bin/pgrep', ['-x', 'NoticesMenuBar'], { stdio: 'ignore' });
    return res.status === 0;
  } catch {
    return false;
  }
}

/**
 * 汇总控制面板顶部仪表盘统计数据
 */
function computeDashboardStats(config) {
  const items = readHistory({ limit: 500 });
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let todayCount = 0;
  let errorCount = 0;
  let attentionCount = 0;
  let durationSum = 0;
  let durationCount = 0;
  const byAgent = {};

  for (const it of items) {
    const ts = Date.parse(it.timestamp || '');
    if (!Number.isNaN(ts) && ts >= startOfDay) todayCount++;
    if (it.kind === 'error') errorCount++;
    if (it.kind === 'attention') attentionCount++;
    if (typeof it.durationMs === 'number' && it.durationMs > 0) {
      durationSum += it.durationMs;
      durationCount++;
    }
    const key = it.agent || 'unknown';
    byAgent[key] = (byAgent[key] || 0) + 1;
  }

  const enabledWebhooks = Object.values(config?.webhooks || {}).filter((w) => w && w.enabled).length;

  return {
    total: items.length,
    todayCount,
    errorCount,
    attentionCount,
    avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : 0,
    byAgent,
    enabledWebhooks,
  };
}

export function createUiServer() {
  const sseClients = new Set();
  let dirWatcher = null;
  let broadcastTimer = null;
  let heartbeatTimer = null;

  function broadcastUpdate(reason = 'change') {
    if (sseClients.size === 0) return;
    clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(() => {
      const cfg = loadConfig();
      const payload = JSON.stringify({
        reason,
        timestamp: Date.now(),
        unread: getUnreadCount(),
        dnd: isDndActive(cfg),
        stats: computeDashboardStats(cfg),
      });
      for (const client of sseClients) {
        try {
          client.write(`event: update\ndata: ${payload}\n\n`);
        } catch {
          sseClients.delete(client);
        }
      }
    }, 220);
  }

  function ensureWatcher() {
    if (dirWatcher) return;
    try {
      const dataDir = ensureDataDir();
      dirWatcher = fs.watch(dataDir, { persistent: false }, (_ev, filename) => {
        if (!filename || /^(history\.jsonl|state\.json|config\.json)$/.test(filename)) {
          broadcastUpdate(filename || 'fs');
        }
      });
      dirWatcher.on('error', () => stopWatcher());
    } catch {
      dirWatcher = null;
    }
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        for (const client of sseClients) {
          try {
            client.write(': keepalive\n\n');
          } catch {
            sseClients.delete(client);
          }
        }
      }, 25_000);
      heartbeatTimer.unref();
    }
  }

  function stopWatcher() {
    if (dirWatcher) {
      try {
        dirWatcher.close();
      } catch {
        // ignore
      }
      dirWatcher = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    clearTimeout(broadcastTimer);
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      if ((method === 'GET' || method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(HTML_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(method === 'HEAD' ? undefined : html);
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write('event: ready\ndata: {"ok":true}\n\n');
        sseClients.add(res);
        ensureWatcher();
        req.on('close', () => {
          sseClients.delete(res);
          if (sseClients.size === 0) stopWatcher();
        });
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname === '/api/state') {
        if (method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        const config = loadConfig();
        sendJson(res, 200, {
          config,
          configPath: getConfigPath(),
          dataDir: getDataDir(),
          platform: process.platform,
          dnd: isDndActive(config),
          unread: getUnreadCount(),
          nativePopupReady: hasNativeMacPopup(),
          menubarReady: fs.existsSync(MACOS_MENUBAR_BIN),
          menubarRunning: isMenuBarRunning(),
          sounds: listMacSystemSounds(),
          hooks: getHooksStatus(),
          stats: computeDashboardStats(config),
          recentHistory: readHistory({ limit: 5 }),
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/config') {
        const body = await readBody(req);
        const saved = saveConfig(body, { merge: true });
        sendJson(res, 200, {
          ok: true,
          config: saved,
          dnd: isDndActive(saved),
          stats: computeDashboardStats(saved),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/config/import') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: '无效的配置 JSON 对象' });
          return;
        }
        const saved = saveConfig(body, { merge: true });
        sendJson(res, 200, {
          ok: true,
          config: saved,
          dnd: isDndActive(saved),
          stats: computeDashboardStats(saved),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/config/reset') {
        const saved = saveConfig(DEFAULT_CONFIG, { merge: false });
        sendJson(res, 200, {
          ok: true,
          config: saved,
          dnd: isDndActive(saved),
          stats: computeDashboardStats(saved),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/dnd') {
        const body = await readBody(req);
        const saved = setDnd({
          enabled: Boolean(body.enabled),
          minutes: body.minutes ? Number(body.minutes) : null,
        });
        sendJson(res, 200, { ok: true, config: saved, dnd: isDndActive(saved) });
        return;
      }

      if (method === 'POST' && pathname === '/api/hooks/install') {
        const body = await readBody(req);
        const targets = Array.isArray(body.targets) ? body.targets : body.agent ? [body.agent] : ['auto'];
        const results = installHooks(targets, { force: Boolean(body.force) });
        sendJson(res, 200, { ok: results.every((r) => r.ok), results, hooks: getHooksStatus() });
        return;
      }

      if (method === 'POST' && pathname === '/api/hooks/uninstall') {
        const body = await readBody(req);
        const targets = Array.isArray(body.targets) ? body.targets : body.agent ? [body.agent] : ['all'];
        const results = uninstallHooks(targets);
        sendJson(res, 200, { ok: true, results, hooks: getHooksStatus() });
        return;
      }

      if (method === 'POST' && pathname === '/api/test/sound') {
        const body = await readBody(req);
        const cfg = loadConfig();
        const soundName = String(body.sound || cfg.sound?.done || 'Glass');
        const volume = body.volume !== undefined ? Number(body.volume) : cfg.sound?.volume ?? 0.85;
        const result = playNotificationSound(
          { kind: 'done' },
          { enabled: true, volume, done: soundName }
        );
        sendJson(res, 200, { ok: Boolean(result?.ok), sound: soundName, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/test/tts') {
        const body = await readBody(req);
        const cfg = loadConfig();
        const ttsCfg = {
          enabled: true,
          voice: body.voice !== undefined ? String(body.voice) : cfg.tts?.voice || '',
          rate: body.rate !== undefined ? Number(body.rate) : cfg.tts?.rate || 195,
          template: body.template !== undefined ? String(body.template) : cfg.tts?.template || '{project}，{title}',
        };
        const result = speakNotification(
          {
            agent: 'antigravity',
            agentLabel: 'Antigravity',
            project: 'agent-notices',
            title: '会话任务已完成',
            durationMs: 42_000,
            message: '全部测试通过，可返回查看结果。',
          },
          ttsCfg
        );
        sendJson(res, 200, { ok: Boolean(result?.ok), result });
        return;
      }

      if (method === 'POST' && pathname === '/api/test/popup') {
        const body = await readBody(req);
        const agent = normalizeAgentAlias(body.agent || 'antigravity');
        const kind = body.kind || (agent === 'ego-lite' ? 'attention' : 'done');
        const sampleMessagesByAgent = {
          antigravity: {
            done: '已完成核心模块开发并通过全部单元测试，点击按钮即可切回 Antigravity 2.0 桌面端。',
            attention: '长任务已运行 1m 42s，等待你确认是否继续合并分支与推送远端。',
            error: '单元测试检测到 1 处断言失败（policy.test.mjs），建议立即查看日志。',
            info: 'Antigravity 2.0 原生多模态弹窗与声音系统运行正常。',
          },
          agy_cli: {
            done: '终端 agy_cli 已完成代码修改与验证，点击按钮即可切回对应终端窗格。',
            attention: 'agy_cli 正在等待你确认下一步方案，点击切回原终端处理。',
            error: 'agy_cli 命令执行返回非零退出码，请切回终端查看输出。',
            info: 'agy_cli 终端专属极光青弹窗与音效运行正常。',
          },
          claude: {
            done: 'Claude Code 已完成代码重构与回归校验，点击按钮直切回 Claude 桌面端。',
            attention: 'Claude Code 正在等待你确认命令执行权限，点击即可切回审批。',
            error: 'Claude Code 执行测试脚本返回非零退出码，请切回查看报错堆栈。',
            info: 'Claude Code 通知管道运行正常。',
          },
          tern: {
            done: 'Tern 中的 omp 会话已完成本轮编码任务，点击直跳对应窗格。',
            attention: 'Tern 窗格正在等待你的输入或授权审批，点击直跳原窗格。',
            error: 'Tern Agent 回合执行出错，点击直跳对应窗格排查。',
            info: 'Tern 专属弹窗与音效配置正常。',
          },
          'ego-lite': {
            done: 'AI 已完成 ego lite 浏览器任务，点击可直切结果标签页。',
            attention: '页面：GitHub OAuth 登录 · 站点：github.com — AI 需要你手动完成登录，完成后可让 AI 继续操作。',
            error: 'ego lite 浏览器任务执行异常，点击切回查看当前页面。',
            info: 'ego lite 状态监听守护运行正常。',
          },
        };
        const sampleTitlesByAgent = {
          antigravity: {
            done: '会话任务已完成',
            attention: '任务等待人工确认',
            error: '任务执行出现错误',
            info: '状态测试提醒',
          },
          agy_cli: {
            done: 'CLI 会话任务已完成',
            attention: 'CLI 任务等待确认',
            error: 'CLI 任务执行出错',
            info: 'agy_cli 状态测试',
          },
          claude: {
            done: 'Claude 会话已完成',
            attention: '等待授权审批',
            error: 'Claude 执行出错',
            info: 'Claude 状态测试',
          },
          tern: {
            done: 'Tern Agent 回合已完成',
            attention: '等待你的输入或审批',
            error: 'Tern Agent 执行出错',
            info: 'Tern 状态测试',
          },
          'ego-lite': {
            done: '浏览器任务已完成',
            attention: '请接管 ego lite 完成登录',
            error: 'ego lite 浏览器任务出错',
            info: 'ego lite 状态测试',
          },
        };
        const sampleMessages = sampleMessagesByAgent[agent] || sampleMessagesByAgent.antigravity;
        const sampleTitles = sampleTitlesByAgent[agent] || sampleTitlesByAgent.antigravity;

        const labelMap = {
          antigravity: 'Antigravity 2.0',
          agy_cli: 'agy_cli',
          claude: 'Claude Code',
          codex: 'Codex CLI',
          cursor: 'Cursor',
          tern: 'Tern · omp',
          'ego-lite': 'ego lite',
        };
        const focusMap = {
          antigravity: { appName: 'Antigravity', bundleId: 'com.google.antigravity', windowHint: 'notices' },
          agy_cli: { ...inferTerminalFocusTarget(), windowHint: 'notices' },
          claude: { appName: 'Claude', bundleId: 'com.anthropic.claudefordesktop', windowHint: 'notices' },
          codex: { appName: 'Terminal', bundleId: 'com.apple.Terminal', windowHint: 'notices' },
          cursor: { appName: 'Cursor', bundleId: 'com.todesktop.230313mzl4w4u92', windowHint: 'notices' },
          tern: { appName: 'Tern', bundleId: 'so.stencil.tern', windowHint: 'notices' },
          'ego-lite': { appName: 'ego lite', bundleId: 'com.citrolabs.ego.lite', windowHint: '' },
        };

        const event = {
          id: `test_${crypto.randomBytes(5).toString('hex')}`,
          timestamp: new Date().toISOString(),
          agent,
          agentLabel: labelMap[agent] || 'Antigravity 2.0',
          kind,
          title: body.title || sampleTitles[kind] || '测试提醒',
          message: body.message || sampleMessages[kind] || sampleMessages.done,
          project: body.project || (agent === 'ego-lite' ? 'checkout-auth-flow' : 'agent-notices'),
          cwd: process.cwd(),
          conversationId: `ui-test-${Date.now()}`,
          durationMs: agent === 'ego-lite' && kind === 'attention' ? null : Number(body.durationSeconds ?? 84) * 1000,
          reason: 'ui_test',
          canceled: false,
          focusTarget: focusMap[agent] || focusMap.antigravity,
        };

        const popupOverrides = { enabled: true };
        if (body.style) popupOverrides.style = body.style;
        if (body.cardVariant) popupOverrides.cardVariant = body.cardVariant;
        if (body.position) popupOverrides.position = body.position;
        if (body.theme) popupOverrides.theme = body.theme;
        if (body.sticky !== undefined) {
          popupOverrides.sticky = Boolean(body.sticky);
          if (body.sticky) popupOverrides.durationSeconds = 0;
        }
        if (body.popupDuration !== undefined && !body.sticky) {
          popupOverrides.durationSeconds = Number(body.popupDuration);
        }

        const result = await dispatchNotification(event, {
          force: true,
          popupOverrides,
          recordHistory: body.recordHistory !== false,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/test/webhook') {
        const body = await readBody(req);
        const channel = body.channel;
        const cfg = loadConfig();
        const channelCfg = body.channelConfig || cfg.webhooks?.[channel];
        const testEvent = {
          id: `wh_${crypto.randomBytes(5).toString('hex')}`,
          timestamp: new Date().toISOString(),
          agent: 'antigravity',
          agentLabel: 'Antigravity',
          kind: 'done',
          title: 'AgentNotices 通道连通性测试',
          message: '这是一条来自 AgentNotices 本地控制台的测试消息，收到即说明 Webhook 通道配置正确！',
          project: 'agent-notices',
          durationMs: 42_000,
        };
        const result = await sendSingleWebhook(channel, testEvent, channelCfg);
        sendJson(res, 200, { ok: Boolean(result.ok), channel, result });
        return;
      }

      if (method === 'GET' && pathname === '/api/history') {
        const limit = Number(urlObj.searchParams.get('limit') || 80);
        const agent = urlObj.searchParams.get('agent') || null;
        const kind = urlObj.searchParams.get('kind') || null;
        const q = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
        const unreadOnly = urlObj.searchParams.get('unreadOnly') === '1';

        let items = readHistory({ limit: q || unreadOnly ? 500 : limit, agent, kind });
        if (unreadOnly) {
          items = items.filter((it) => it.read === false);
        }
        if (q) {
          items = items.filter((it) => {
            const hay = `${it.project || ''} ${it.title || ''} ${it.message || ''} ${it.agentLabel || ''} ${it.agent || ''}`.toLowerCase();
            return hay.includes(q);
          });
        }
        items = items.slice(0, limit);

        sendJson(res, 200, {
          items,
          unread: getUnreadCount(),
          stats: computeDashboardStats(loadConfig()),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/history/read-all') {
        markAllRead();
        sendJson(res, 200, { ok: true, unread: 0 });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/history') {
        clearHistory();
        sendJson(res, 200, { ok: true, unread: 0 });
        return;
      }

      if (method === 'POST' && pathname === '/api/focus') {
        const body = await readBody(req);
        const ok = await focusApp(body.focusTarget);
        sendJson(res, 200, { ok });
        return;
      }

      if (method === 'POST' && pathname === '/api/menubar/start') {
        if (process.platform !== 'darwin' || !fs.existsSync(MACOS_MENUBAR_BIN)) {
          sendJson(res, 400, { ok: false, error: 'macOS 菜单栏助手未编译或当前非 macOS 系统。' });
          return;
        }
        if (isMenuBarRunning()) {
          sendJson(res, 200, { ok: true, alreadyRunning: true });
          return;
        }
        const child = spawn(
          MACOS_MENUBAR_BIN,
          ['--cli', CLI_ENTRY, '--node', process.execPath, '--data-dir', getDataDir()],
          { detached: true, stdio: 'ignore' }
        );
        child.unref();
        sendJson(res, 200, { ok: true, alreadyRunning: false });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  server.on('close', () => {
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    stopWatcher();
  });

  return server;
}

export async function startUiServer({ port = 47890, openBrowser = false } = {}) {
  const server = createUiServer();
  const url = `http://127.0.0.1:${port}`;
  return new Promise((resolve, reject) => {
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.log(`AgentNotices Web 控制台已在运行：${url}`);
        if (openBrowser) openUrlInBrowser(url);
        resolve(null);
      } else {
        reject(err);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      console.log(`✓ AgentNotices Web 控制台已启动：${url}`);
      console.log('  按 Ctrl+C 停止服务');
      if (openBrowser) openUrlInBrowser(url);
      resolve(server);
    });
  });
}
