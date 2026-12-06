import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig, ensureDataDir, getDataDir } from '../config.mjs';
import { handleEgoLiteHook, sanitizeUrlHost } from '../adapters/ego-lite.mjs';
import { dispatchNotification } from '../channels/index.mjs';

const execFileAsync = promisify(execFile);
const STATE_FILE_RE = /^space-(\d+)@browser-host-(\d+)\.(\d+)\.json$/;
const SPACES_MARKER = '__AGENT_NOTICES_EGO_SPACES__';

/**
 * 解析 ~/.ego-browser/state/ 下的状态文件名。
 * 例如：space-11@browser-host-11677.6.json -> { spaceId: 11, pid: 11677, seq: 6 }
 */
export function parseEgoStateFilename(filename) {
  const m = String(filename || '').match(STATE_FILE_RE);
  if (!m) return null;
  return {
    spaceId: Number(m[1]),
    pid: Number(m[2]),
    seq: Number(m[3]),
    browserInstanceId: `browser-host:${m[2]}`,
    spaceKey: `browser-host:${m[2]}:${m[1]}`,
  };
}

/**
 * 读取状态目录并按 spaceKey 聚合，每个 TaskSpace 仅保留最新 seq 的快照，
 * 避免版本文件滚动 (.6.json -> .7.json) 被误判为空间删除。
 */
export function readEgoStateSnapshot(stateDir) {
  const latestBySpace = new Map();
  if (!stateDir || !fs.existsSync(stateDir)) return latestBySpace;

  let entries = [];
  try {
    entries = fs.readdirSync(stateDir);
  } catch {
    return latestBySpace;
  }

  for (const name of entries) {
    const parsed = parseEgoStateFilename(name);
    if (!parsed) continue;
    const prev = latestBySpace.get(parsed.spaceKey);
    if (prev && prev.seq > parsed.seq) continue;

    const fullPath = path.join(stateDir, name);
    try {
      const stat = fs.statSync(fullPath);
      const raw = fs.readFileSync(fullPath, 'utf8');
      if (!raw.trim()) continue;
      const data = JSON.parse(raw);

      const pageEntries = data?.pages && typeof data.pages === 'object' ? Object.values(data.pages) : [];
      const pageTargetIds = pageEntries
        .map((p) => (typeof p?.targetId === 'string' ? p.targetId : ''))
        .filter(Boolean);
      const retainedTargets = Array.isArray(data?.retainedTargets)
        ? data.retainedTargets.filter((t) => typeof t === 'string' && t)
        : [];
      const unmanagedTargets = data?.unmanagedTargets && typeof data.unmanagedTargets === 'object'
        ? Object.keys(data.unmanagedTargets)
        : [];

      const primaryTargetId = pageTargetIds[0] || retainedTargets[0] || unmanagedTargets[0] || '';

      latestBySpace.set(parsed.spaceKey, {
        ...parsed,
        filePath: fullPath,
        mtimeMs: stat.mtimeMs,
        initialized: Boolean(data?.initialized),
        userControlPending: Boolean(data?.userControlPending),
        primaryTargetId,
        pageTargetIds,
        retainedTargets,
      });
    } catch {
      // 文件可能正在写入中，跳过本轮等待下次扫描
    }
  }

  return latestBySpace;
}

/**
 * 判断指定 PID 进程是否仍存活（用于区分“单个任务空间收尾”与“用户退出整个 ego lite 浏览器”）。
 */
export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function resolveEgoBrowserBin(homeDir = os.homedir()) {
  const candidates = [
    path.join(homeDir, '.local', 'bin', 'ego-browser'),
    path.join(homeDir, '.local', 'share', 'ego', 'active_version_dir', 'Helpers', 'ego-browser'),
    '/usr/local/bin/ego-browser',
    '/opt/homebrew/bin/ego-browser',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'ego-browser';
}

/**
 * 通过 ego lite 本地 CDP 端口查询活跃页面标题与安全主机名（< 5ms，静默容错）。
 */
export async function fetchEgoCdpTargets({ cdpPort = 9333, timeoutMs = 800 } = {}) {
  const result = new Map();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
      signal: controller.signal,
    });
    if (!resp.ok) return result;
    const list = await resp.json();
    if (!Array.isArray(list)) return result;
    for (const item of list) {
      if (!item || typeof item.id !== 'string') continue;
      result.set(item.id, {
        id: item.id,
        title: String(item.title || '').trim(),
        url: String(item.url || '').trim(),
        host: sanitizeUrlHost(item.url),
        type: String(item.type || ''),
      });
    }
  } catch {
    // 浏览器未运行或未开启 CDP 时静默降级
  } finally {
    clearTimeout(timer);
  }
  return result;
}

/**
 * 按需通过 ego-browser CLI 获取实时 TaskSpace 列表（真实任务名 + ownership 状态）。
 * 仅在活跃 AI 控制期或刚捕获接管跃迁时按需调用，平时零子进程开销。
 */
export async function fetchEgoTaskSpaces({ homeDir = os.homedir(), timeoutMs = 2500 } = {}) {
  const bin = resolveEgoBrowserBin(homeDir);
  const script = `console.log(${JSON.stringify(SPACES_MARKER)} + JSON.stringify(await listTaskSpaces()));`;
  try {
    const { stdout } = await execFileAsync(bin, ['nodejs', '-e', script], {
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
    });
    const lines = String(stdout || '').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const idx = lines[i].indexOf(SPACES_MARKER);
      if (idx === -1) continue;
      const arr = JSON.parse(lines[i].slice(idx + SPACES_MARKER.length));
      if (!Array.isArray(arr)) return null;
      const map = new Map();
      for (const s of arr) {
        if (!s || typeof s.id !== 'number') continue;
        map.set(s.id, {
          id: s.id,
          name: String(s.name || '').trim(),
          ownership: String(s.ownership || '').trim(),
          createdBy: String(s.createdBy || '').trim(),
          recentTabTitles: Array.isArray(s.recentTabTitles)
            ? s.recentTabTitles.map((t) => String(t || '').trim()).filter(Boolean)
            : [],
        });
      }
      return map;
    }
  } catch {
    // 浏览器未运行或 CLI 不可用时静默降级，纯文件监控继续工作
  }
  return null;
}

/**
 * 纯状态机：双源追踪 ego lite TaskSpace 跃迁（状态文件 userControlPending + 实时 listTaskSpaces ownership），
 * 产出标准人工接管与完成事件，内置单轮接管去重与归还后自动复位。
 */
export function createEgoLiteStateTracker({
  removalConfirmMs = 700,
  isBrowserPidAlive = isPidAlive,
} = {}) {
  const known = new Map(); // spaceKey -> record
  const pendingRemovals = new Map(); // spaceKey -> firstMissingAt
  const delegatedBySpaceId = new Map(); // spaceId -> { awaitingUser, ownership, spaceName, tabTitle }
  let initializedBaseline = false;

  function findCdpTargetByTitle(cdpTargets, title) {
    if (!(cdpTargets instanceof Map) || !title) return null;
    for (const item of cdpTargets.values()) {
      if (item.type === 'page' && item.title === title) return item;
    }
    return null;
  }

  function enrichWithMetadata(snap, cdpTargets, taskSpaces, cachedMeta) {
    const spaceInfo = taskSpaces instanceof Map ? taskSpaces.get(snap.spaceId) : null;
    const spaceName = spaceInfo?.name || cachedMeta?.spaceName || '';
    const targetCandidates = [
      ...(snap?.pageTargetIds || []),
      ...(snap?.retainedTargets || []),
      snap?.primaryTargetId,
    ].filter(Boolean);

    if (cdpTargets instanceof Map) {
      for (const tid of targetCandidates) {
        const hit = cdpTargets.get(tid);
        if (hit) {
          return {
            spaceName,
            targetId: tid,
            tabTitle: hit.title || spaceInfo?.recentTabTitles?.[0] || cachedMeta?.tabTitle || '',
            url: hit.url || cachedMeta?.url || '',
            host: hit.host || cachedMeta?.host || '',
          };
        }
      }
    }

    return {
      spaceName,
      targetId: targetCandidates[0] || cachedMeta?.targetId || '',
      tabTitle: spaceInfo?.recentTabTitles?.[0] || cachedMeta?.tabTitle || '',
      url: cachedMeta?.url || '',
      host: cachedMeta?.host || '',
    };
  }

  /**
   * 喂入一次快照，返回本轮触发的事件数组。
   * @param {Map<string, object>} snapshot
   * @param {{ nowMs?: number, cdpTargets?: Map<string, object>|null, taskSpaces?: Map<number, object>|null }} opts
   */
  function step(snapshot, { nowMs = Date.now(), cdpTargets = null, taskSpaces = null } = {}) {
    const events = [];

    // 1. 首次调用建立基线快照：记录当前已存在空间，绝不对历史僵尸文件或旧接管态误报
    if (!initializedBaseline) {
      initializedBaseline = true;
      for (const [spaceKey, snap] of snapshot.entries()) {
        const meta = enrichWithMetadata(snap, cdpTargets, taskSpaces, null);
        const spaceInfo = taskSpaces instanceof Map ? taskSpaces.get(snap.spaceId) : null;
        const awaitingUser = Boolean(snap.userControlPending || spaceInfo?.ownership === 'agentDelegatedToUser');
        known.set(spaceKey, {
          ...snap,
          ...meta,
          awaitingUser,
          startedAt: snap.initialized ? nowMs : null,
        });
        if (awaitingUser || spaceInfo) {
          delegatedBySpaceId.set(snap.spaceId, {
            awaitingUser,
            ownership: spaceInfo?.ownership || (awaitingUser ? 'agentDelegatedToUser' : 'agent'),
            spaceName: meta.spaceName,
            tabTitle: meta.tabTitle,
          });
        }
      }
      if (taskSpaces instanceof Map) {
        for (const [sid, info] of taskSpaces.entries()) {
          if (info.createdBy !== 'agent') continue;
          if (!delegatedBySpaceId.has(sid)) {
            delegatedBySpaceId.set(sid, {
              awaitingUser: info.ownership === 'agentDelegatedToUser',
              ownership: info.ownership,
              spaceName: info.name,
              tabTitle: info.recentTabTitles?.[0] || '',
            });
          }
        }
      }
      return events;
    }

    const handledSpaceIdsThisStep = new Set();

    // 2. 处理状态文件新增与更新（快路径：捕获 userControlPending 与任务生命周期）
    for (const [spaceKey, snap] of snapshot.entries()) {
      pendingRemovals.delete(spaceKey);
      handledSpaceIdsThisStep.add(snap.spaceId);

      const prev = known.get(spaceKey);
      const spaceInfo = taskSpaces instanceof Map ? taskSpaces.get(snap.spaceId) : null;
      const meta = enrichWithMetadata(snap, cdpTargets, taskSpaces, prev);
      const prevDelegated = delegatedBySpaceId.get(snap.spaceId);

      const currentlyAwaitingUser = Boolean(
        snap.userControlPending || spaceInfo?.ownership === 'agentDelegatedToUser'
      );
      const wasAwaitingUser = Boolean(prev?.awaitingUser || prevDelegated?.awaitingUser);

      if (!prev) {
        // 启动后新出现的任务空间
        known.set(spaceKey, {
          ...snap,
          ...meta,
          awaitingUser: currentlyAwaitingUser,
          startedAt: snap.initialized ? nowMs : null,
        });
        delegatedBySpaceId.set(snap.spaceId, {
          awaitingUser: currentlyAwaitingUser,
          ownership: spaceInfo?.ownership || (currentlyAwaitingUser ? 'agentDelegatedToUser' : 'agent'),
          spaceName: meta.spaceName,
          tabTitle: meta.tabTitle,
        });

        if (snap.initialized) {
          events.push({
            event: 'task_started',
            spaceId: snap.spaceId,
            browserInstanceId: snap.browserInstanceId,
            spaceName: meta.spaceName,
            targetId: meta.targetId,
            tabTitle: meta.tabTitle,
            url: meta.url,
            host: meta.host,
          });
        }
        if (currentlyAwaitingUser && !wasAwaitingUser) {
          events.push({
            event: 'user_control_pending',
            spaceId: snap.spaceId,
            browserInstanceId: snap.browserInstanceId,
            spaceName: meta.spaceName,
            targetId: meta.targetId,
            tabTitle: meta.tabTitle,
            url: meta.url,
            host: meta.host,
          });
        }
        continue;
      }

      // 已有空间：激活计时（false -> true）
      let startedAt = prev.startedAt;
      if (!prev.initialized && snap.initialized) {
        startedAt = nowMs;
        events.push({
          event: 'task_started',
          spaceId: snap.spaceId,
          browserInstanceId: snap.browserInstanceId,
          spaceName: meta.spaceName,
          targetId: meta.targetId,
          tabTitle: meta.tabTitle,
          url: meta.url,
          host: meta.host,
        });
      }

      // 人工接管跃迁（非接管态 -> 接管态，统一去重防双触发）
      if (currentlyAwaitingUser && !wasAwaitingUser) {
        events.push({
          event: 'user_control_pending',
          spaceId: snap.spaceId,
          browserInstanceId: snap.browserInstanceId,
          spaceName: meta.spaceName,
          targetId: meta.targetId,
          tabTitle: meta.tabTitle,
          url: meta.url,
          host: meta.host,
        });
      }

      // 任务完成并保留结果页跃迁（initialized: true -> false）
      if (prev.initialized && !snap.initialized) {
        const durationMs = typeof startedAt === 'number' ? Math.max(0, nowMs - startedAt) : null;
        events.push({
          event: 'task_completed',
          spaceId: snap.spaceId,
          browserInstanceId: snap.browserInstanceId,
          spaceName: meta.spaceName,
          targetId: snap.retainedTargets[0] || meta.targetId,
          retainedTargets: snap.retainedTargets,
          keptTabsCount: snap.retainedTargets.length,
          tabTitle: meta.tabTitle,
          url: meta.url,
          host: meta.host,
          durationMs,
        });
        startedAt = null;
      }

      known.set(spaceKey, {
        ...snap,
        ...meta,
        awaitingUser: currentlyAwaitingUser,
        startedAt,
      });
      delegatedBySpaceId.set(snap.spaceId, {
        awaitingUser: currentlyAwaitingUser,
        ownership: spaceInfo?.ownership || (currentlyAwaitingUser ? 'agentDelegatedToUser' : 'agent'),
        spaceName: meta.spaceName,
        tabTitle: meta.tabTitle,
      });
    }

    // 3. 兜底路径：通过 listTaskSpaces 捕获浏览器直接触发的 ownership === "agentDelegatedToUser"
    if (taskSpaces instanceof Map) {
      const liveAgentIds = new Set();
      for (const [sid, info] of taskSpaces.entries()) {
        if (info.createdBy !== 'agent') continue;
        liveAgentIds.add(sid);
        if (handledSpaceIdsThisStep.has(sid)) continue;

        const prevDel = delegatedBySpaceId.get(sid);
        const nowDelegated = info.ownership === 'agentDelegatedToUser';
        const tabTitle = info.recentTabTitles?.[0] || prevDel?.tabTitle || '';
        const matchedTarget = findCdpTargetByTitle(cdpTargets, tabTitle);

        if (nowDelegated && !prevDel?.awaitingUser) {
          events.push({
            event: 'user_control_pending',
            spaceId: sid,
            browserInstanceId: 'local',
            spaceName: info.name,
            targetId: matchedTarget?.id || '',
            tabTitle: matchedTarget?.title || tabTitle,
            url: matchedTarget?.url || '',
            host: matchedTarget?.host || '',
          });
        }

        delegatedBySpaceId.set(sid, {
          awaitingUser: nowDelegated,
          ownership: info.ownership,
          spaceName: info.name,
          tabTitle,
        });
      }

      // 清理已彻底关闭的空间状态，释放空间 ID 复用
      for (const sid of Array.from(delegatedBySpaceId.keys())) {
        if (!liveAgentIds.has(sid) && !handledSpaceIdsThisStep.has(sid)) {
          delegatedBySpaceId.delete(sid);
        }
      }
    }

    // 4. 处理状态文件消失的空间（Agent 调用 finish({ keep: [] }) 关闭空间）
    for (const [spaceKey, prev] of known.entries()) {
      if (snapshot.has(spaceKey)) continue;

      if (!prev.initialized) {
        known.delete(spaceKey);
        pendingRemovals.delete(spaceKey);
        delegatedBySpaceId.delete(prev.spaceId);
        continue;
      }

      const firstMissingAt = pendingRemovals.get(spaceKey);
      if (firstMissingAt === undefined) {
        pendingRemovals.set(spaceKey, nowMs);
        continue;
      }

      if (nowMs - firstMissingAt < removalConfirmMs) {
        continue;
      }

      pendingRemovals.delete(spaceKey);
      known.delete(spaceKey);
      delegatedBySpaceId.delete(prev.spaceId);

      if (!isBrowserPidAlive(prev.pid)) {
        continue;
      }

      const durationMs = typeof prev.startedAt === 'number' ? Math.max(0, firstMissingAt - prev.startedAt) : null;
      events.push({
        event: 'task_completed',
        spaceId: prev.spaceId,
        browserInstanceId: prev.browserInstanceId,
        spaceName: prev.spaceName || '',
        targetId: '',
        retainedTargets: [],
        keptTabsCount: 0,
        tabTitle: prev.tabTitle || '',
        url: prev.url || '',
        host: prev.host || '',
        durationMs,
      });
    }

    return events;
  }

  function hasPendingRemovals() {
    return pendingRemovals.size > 0;
  }

  return {
    step,
    hasPendingRemovals,
  };
}

export function getEgoLiteWatcherPidPath() {
  return path.join(getDataDir(), 'ego-lite-watcher.pid');
}

export function isEgoLiteWatcherRunning() {
  const pidPath = getEgoLiteWatcherPidPath();
  if (!fs.existsSync(pidPath)) return { running: false, pid: null };
  try {
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    if (isPidAlive(pid)) return { running: true, pid };
  } catch {
    // ignore
  }
  return { running: false, pid: null };
}

/**
 * 启动 ego lite 后台状态监听器：
 * 结合 fs.watch + 按需 CDP/listTaskSpaces 双源同步，实时将 AI 移交控制权（登录/验证/人工操作）派发到 AgentNotices。
 */
export async function startEgoLiteWatcher({
  homeDir = os.homedir(),
  stateDir = null,
  cdpPort = 9333,
  pollIntervalMs = 2500,
  ownershipPollMs = 4000,
  removalConfirmMs = 700,
  quiet = false,
} = {}) {
  const resolvedStateDir = stateDir || path.join(homeDir, '.ego-browser', 'state');
  ensureDataDir();
  const pidPath = getEgoLiteWatcherPidPath();

  // 单实例保护
  const existing = isEgoLiteWatcherRunning();
  if (existing.running && existing.pid !== process.pid) {
    if (!quiet) {
      console.log(`ego lite 监听器已在运行中 (PID ${existing.pid})。`);
    }
    return { alreadyRunning: true, pid: existing.pid, stop: () => {} };
  }
  fs.writeFileSync(pidPath, `${process.pid}\n`, 'utf8');

  const tracker = createEgoLiteStateTracker({ removalConfirmMs });
  let running = true;
  let scanning = false;
  let queuedScan = false;
  let watcher = null;
  let debounceTimer = null;
  let removalTimer = null;
  let lastTaskSpacesFetchMs = 0;
  let cachedTaskSpaces = null;
  let baselineDone = false;

  async function runScan({ fromFsEvent = false } = {}) {
    if (!running) return;
    if (scanning) {
      queuedScan = true;
      return;
    }
    scanning = true;
    try {
      const now = Date.now();
      const snapshot = readEgoStateSnapshot(resolvedStateDir);
      const spacesArr = Array.from(snapshot.values());
      const hasAnyState = spacesArr.some((s) => s.initialized || s.userControlPending);

      const cdpTargets = hasAnyState ? await fetchEgoCdpTargets({ cdpPort }) : null;

      // 判断是否存在真实活跃中的 AI 空间（targetId 仍在当前 CDP 中，过滤陈旧僵尸文件）
      const hasLiveActiveSpace =
        cdpTargets instanceof Map &&
        cdpTargets.size > 0 &&
        spacesArr.some((s) => {
          if (!s.initialized && !s.userControlPending) return false;
          const tids = [...s.pageTargetIds, ...s.retainedTargets, s.primaryTargetId].filter(Boolean);
          return tids.some((tid) => cdpTargets.has(tid));
        });

      const hasPendingInFsEvent = fromFsEvent && spacesArr.some((s) => s.userControlPending);

      // 按需查询 listTaskSpaces：仅在首次基线、刚捕获接管事件、或活跃 AI 空间每隔 ownershipPollMs 时查询
      let taskSpaces = cachedTaskSpaces;
      const shouldFetchTaskSpaces =
        (!baselineDone && hasLiveActiveSpace) ||
        hasPendingInFsEvent ||
        (hasLiveActiveSpace && now - lastTaskSpacesFetchMs >= ownershipPollMs);

      if (shouldFetchTaskSpaces) {
        lastTaskSpacesFetchMs = now;
        const fresh = await fetchEgoTaskSpaces({ homeDir });
        if (fresh) {
          taskSpaces = fresh;
          cachedTaskSpaces = fresh;
        }
      } else if (!hasLiveActiveSpace) {
        cachedTaskSpaces = null;
        taskSpaces = null;
      }

      const emitted = tracker.step(snapshot, { nowMs: Date.now(), cdpTargets, taskSpaces });
      baselineDone = true;

      for (const rawEv of emitted) {
        const config = loadConfig();
        const { event } = handleEgoLiteHook(
          { ...rawEv, cdpPort },
          { eventOverride: rawEv.event, config }
        );
        if (event) {
          await dispatchNotification(event, { config }).catch(() => {});
        }
      }

      if (tracker.hasPendingRemovals() && !removalTimer) {
        removalTimer = setTimeout(() => {
          removalTimer = null;
          scheduleScan(0, false);
        }, removalConfirmMs + 80);
      }
    } finally {
      scanning = false;
      if (queuedScan && running) {
        queuedScan = false;
        scheduleScan(120, false);
      }
    }
  }

  function scheduleScan(delayMs = 150, fromFsEvent = false) {
    if (!running) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runScan({ fromFsEvent }).catch(() => {});
    }, delayMs);
  }

  function attachDirWatcher() {
    if (watcher || !running) return;
    if (!fs.existsSync(resolvedStateDir)) return;
    try {
      watcher = fs.watch(resolvedStateDir, () => {
        scheduleScan(120, true);
      });
      watcher.on('error', () => {
        try {
          watcher?.close();
        } catch {
          // ignore
        }
        watcher = null;
      });
    } catch {
      watcher = null;
    }
  }

  // 建立初始基线
  await runScan({ fromFsEvent: false });
  attachDirWatcher();

  // 低频兜底轮询：目录新建后自动挂载 fs.watch，活跃期同步检查 ownership
  const pollTimer = setInterval(() => {
    if (!watcher) attachDirWatcher();
    scheduleScan(0, false);
  }, pollIntervalMs);

  const stop = () => {
    if (!running) return;
    running = false;
    clearInterval(pollTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    if (removalTimer) clearTimeout(removalTimer);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watcher = null;
    }
    try {
      const recorded = Number(fs.readFileSync(pidPath, 'utf8').trim());
      if (recorded === process.pid) fs.unlinkSync(pidPath);
    } catch {
      // ignore
    }
  };

  process.once('SIGINT', () => {
    stop();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    stop();
    process.exit(0);
  });

  if (!quiet) {
    console.log(`✓ ego lite 状态监听器已启动，正在监控 ${resolvedStateDir}`);
  }

  return { alreadyRunning: false, pid: process.pid, stop };
}
