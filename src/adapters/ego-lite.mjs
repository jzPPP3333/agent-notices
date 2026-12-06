import crypto from 'node:crypto';
import { consumeTurnDuration, markTurnStart } from '../store.mjs';

/**
 * 仅提取 URL 的安全主机名（剥离路径与查询参数），避免 OAuth code / token 落入弹窗或历史记录。
 */
export function sanitizeUrlHost(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return u.hostname || '';
  } catch {
    return '';
  }
}

/**
 * 仅在内存中根据页面标题与 URL 路径（不含 query 参数值）推断人工接管场景，
 * 产出精准可读的提醒标题与引导文案，绝不保存原始 URL/token。
 */
export function inferEgoHandOffAction({ tabTitle = '', url = '', spaceName = '', reasonHint = '' } = {}) {
  let safePath = '';
  try {
    if (url) {
      const u = new URL(String(url));
      safePath = `${u.hostname}${u.pathname}`;
    }
  } catch {
    safePath = '';
  }

  const hay = `${reasonHint} ${tabTitle} ${safePath} ${spaceName}`.toLowerCase();

  if (/(captcha|recaptcha|turnstile|hcaptcha|challenge|2fa|mfa|otp|totp|two[-_ ]?factor|verify|verification|人机|验证码|安全验证|安全校验|扫码验证|滑动验证)/.test(hay)) {
    return {
      actionKey: 'verify',
      title: '请接管 ego lite 完成验证',
      hint: 'AI 遇到验证或安全校验，请切回 ego lite 完成后让 AI 继续。',
    };
  }

  if (/(login|log[-_ ]?in|signin|sign[-_ ]?in|oauth|sso|passport|auth\/|accounts\.google|登录|登入|账号登录|扫码登录)/.test(hay)) {
    return {
      actionKey: 'login',
      title: '请接管 ego lite 完成登录',
      hint: 'AI 需要你手动完成账号登录，登录完成后可让 AI 继续操作。',
    };
  }

  if (/(checkout|payment|cashier|billing|pay\/|支付|收银台|结算|付款)/.test(hay)) {
    return {
      actionKey: 'payment',
      title: '请接管 ego lite 确认支付',
      hint: 'AI 停留在支付或结算环节，请切回 ego lite 亲自确认操作。',
    };
  }

  if (/(consent|authorize|permission|授权|同意并继续|权限确认)/.test(hay)) {
    return {
      actionKey: 'authorize',
      title: '请接管 ego lite 确认授权',
      hint: 'AI 遇到授权或权限确认，请切回 ego lite 处理后继续。',
    };
  }

  return {
    actionKey: 'takeover',
    title: '需要你接管 ego lite 继续操作',
    hint: 'AI 已暂停并移交浏览器控制权，请切回 ego lite 完成登录、验证或手动操作。',
  };
}

function resolveEgoProject({ spaceName, tabTitle, host, spaceId }) {
  const name = String(spaceName || '').trim();
  if (name) return name.length > 32 ? `${name.slice(0, 31)}…` : name;
  const title = String(tabTitle || '').trim();
  if (title) return title.length > 32 ? `${title.slice(0, 31)}…` : title;
  if (host) return host;
  if (spaceId !== undefined && spaceId !== null && spaceId !== '') {
    return `Space #${spaceId}`;
  }
  return 'ego lite';
}

function buildEgoFocusTarget({ tabTitle, spaceName, targetId, cdpPort }) {
  return {
    appName: 'ego lite',
    bundleId: 'com.citrolabs.ego.lite',
    windowHint: String(tabTitle || spaceName || '').trim(),
    egoTargetId: String(targetId || '').trim(),
    egoCdpPort: Number(cdpPort || 9333),
  };
}

/**
 * ego lite（ego-browser / ecolite）事件适配器。
 * 核心聚焦：AI 控制浏览器需要人类接管（登录 / 验证码 / 2FA / 授权 / 手动操作）时的常驻强提醒。
 * 普通浏览器任务完成提醒默认关闭（可通过 config.policy.egoLiteNotifyOnComplete = true 按需开启）。
 */
export function handleEgoLiteHook(payload, { eventOverride = null, config = null } = {}) {
  const hookEvent = String(eventOverride || payload?.event || payload?.type || 'user_control_pending').trim();
  const spaceId = payload?.spaceId ?? payload?.space_id ?? 'default';
  const browserInstanceId = String(payload?.browserInstanceId || payload?.browser_instance_id || 'local').trim();
  const conversationId = `space:${browserInstanceId}:${spaceId}`;
  const sessionKey = `ego-lite:${conversationId}`;

  const spaceName = String(payload?.spaceName || payload?.name || '').trim();
  const tabTitle = String(payload?.tabTitle || payload?.pageTitle || '').trim();
  const rawUrl = String(payload?.url || payload?.pageUrl || '').trim();
  const host = sanitizeUrlHost(rawUrl) || sanitizeUrlHost(payload?.host) || String(payload?.host || '').replace(/[/?#].*$/, '').trim();
  const targetId = String(payload?.targetId || payload?.target_id || '').trim();
  const cdpPort = Number(payload?.cdpPort || 9333);
  const project = resolveEgoProject({ spaceName, tabTitle, host, spaceId });
  const focusTarget = buildEgoFocusTarget({ tabTitle, spaceName, targetId, cdpPort });

  if (hookEvent === 'task_started' || hookEvent === 'space_active') {
    markTurnStart(sessionKey, {
      reset: true,
      metadata: { spaceId, spaceName, tabTitle, targetId, host },
    });
    return { stdout: {}, event: null };
  }

  if (
    hookEvent === 'user_control_pending' ||
    hookEvent === 'hand_off' ||
    hookEvent === 'waiting_user' ||
    hookEvent === 'delegated_to_user'
  ) {
    const inferred = inferEgoHandOffAction({
      tabTitle,
      url: rawUrl,
      spaceName,
      reasonHint: payload?.reasonHint || '',
    });

    const contextParts = [];
    if (tabTitle && tabTitle !== project) contextParts.push(`页面：${tabTitle}`);
    if (host) contextParts.push(`站点：${host}`);
    const customMsg = String(payload?.message || '').trim();
    const message = customMsg || (contextParts.length ? `${contextParts.join(' · ')} — ${inferred.hint}` : inferred.hint);

    return {
      stdout: {},
      event: {
        id: `ego_${crypto.randomBytes(6).toString('hex')}`,
        timestamp: new Date().toISOString(),
        agent: 'ego-lite',
        agentLabel: 'ego lite',
        kind: 'attention',
        title: inferred.title,
        message,
        userPrompt: '',
        assistantText: message,
        errorText: '',
        project,
        cwd: '',
        conversationId,
        durationMs: null,
        reason: `user_control_${inferred.actionKey}`,
        canceled: false,
        isSubagent: false,
        waitingBackground: false,
        focusTarget,
        meta: { spaceId, spaceName, tabTitle, host, targetId, actionKey: inferred.actionKey },
      },
    };
  }

  if (hookEvent === 'task_completed' || hookEvent === 'space_finished' || hookEvent === 'done') {
    const trackedDuration = consumeTurnDuration(sessionKey);
    // 默认聚焦“人工接管提醒”，仅当用户显式开启 egoLiteNotifyOnComplete 时才发普通任务完成提醒
    if (config?.policy?.egoLiteNotifyOnComplete !== true) {
      return { stdout: {}, event: null };
    }

    const rawDuration = typeof payload?.durationMs === 'number' && Number.isFinite(payload.durationMs)
      ? payload.durationMs
      : null;
    const durationMs = trackedDuration ?? rawDuration;

    const keptCount = Number(
      payload?.keptTabsCount ??
        (Array.isArray(payload?.retainedTargets) ? payload.retainedTargets.length : 0)
    );
    const title = keptCount > 0 ? '浏览器任务已完成（已保留结果页）' : '浏览器任务已完成';

    const details = [];
    if (tabTitle && tabTitle !== project) details.push(`页面：${tabTitle}`);
    if (host) details.push(`站点：${host}`);
    if (keptCount > 0) details.push(`保留 ${keptCount} 个结果标签页`);
    const customMsg = String(payload?.message || '').trim();
    const fallback = keptCount > 0
      ? 'AI 已完成浏览器操作并为你保留了结果页，点击可直切查看。'
      : 'AI 已完成 ego lite 浏览器任务并收尾关闭任务空间。';
    const message = customMsg || (details.length ? `${details.join(' · ')}。` : fallback);

    return {
      stdout: {},
      event: {
        id: `ego_${crypto.randomBytes(6).toString('hex')}`,
        timestamp: new Date().toISOString(),
        agent: 'ego-lite',
        agentLabel: 'ego lite',
        kind: 'done',
        title,
        message,
        userPrompt: '',
        assistantText: message,
        errorText: '',
        project,
        cwd: '',
        conversationId,
        durationMs,
        reason: keptCount > 0 ? 'finished_kept' : 'finished',
        canceled: false,
        isSubagent: false,
        waitingBackground: false,
        focusTarget,
        meta: { spaceId, spaceName, tabTitle, host, targetId, keptCount },
      },
    };
  }

  if (hookEvent === 'task_error' || hookEvent === 'error') {
    const trackedDuration = consumeTurnDuration(sessionKey);
    const rawDuration = typeof payload?.durationMs === 'number' && Number.isFinite(payload.durationMs)
      ? payload.durationMs
      : null;
    const errorText = String(payload?.error || payload?.message || 'ego lite 浏览器任务执行异常。').trim();

    return {
      stdout: {},
      event: {
        id: `ego_${crypto.randomBytes(6).toString('hex')}`,
        timestamp: new Date().toISOString(),
        agent: 'ego-lite',
        agentLabel: 'ego lite',
        kind: 'error',
        title: 'ego lite 浏览器任务出错',
        message: `错误：${errorText}`,
        userPrompt: '',
        assistantText: '',
        errorText,
        project,
        cwd: '',
        conversationId,
        durationMs: trackedDuration ?? rawDuration,
        reason: 'error',
        canceled: false,
        isSubagent: false,
        waitingBackground: false,
        focusTarget,
        meta: { spaceId, spaceName, tabTitle, host, targetId },
      },
    };
  }

  return { stdout: {}, event: null };
}
