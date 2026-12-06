import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function resolveTernBin() {
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'tern'),
    '/Applications/Tern.app/Contents/MacOS/tern',
    '/usr/local/bin/tern',
    '/opt/homebrew/bin/tern',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'tern';
}

/**
 * Return the currently focused macOS application { appName, bundleId }, or null on other platforms.
 */
export async function getFrontmostApp() {
  if (process.platform !== 'darwin') return null;
  const script =
    'tell application "System Events" to get {name, bundle identifier} of first application process whose frontmost is true';
  try {
    const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script], { timeout: 1500 });
    const parts = stdout.trim().split(',').map((s) => s.trim());
    return {
      appName: parts[0] || '',
      bundleId: parts[1] || '',
    };
  } catch {
    return null;
  }
}

export function isSameFocusTarget(frontmost, target) {
  if (!frontmost || !target) return false;
  let sameApp = false;
  if (frontmost.bundleId && target.bundleId) {
    if (frontmost.bundleId.toLowerCase() === target.bundleId.toLowerCase()) sameApp = true;
  }
  if (!sameApp && frontmost.appName && target.appName) {
    if (frontmost.appName.toLowerCase() === target.appName.toLowerCase()) sameApp = true;
  }
  if (!sameApp) return false;
  // 若目标携带具体 Tern 窗格焦点判定，仅当该窗格在当前显示 Session + 当前显示 Tab 中处于 focused 时才视为正在盯看
  if (typeof target.ternPaneIsActive === 'boolean') {
    return target.ternPaneIsActive;
  }
  return true;
}

/**
 * Inspect Tern daemon state to resolve exact Session/Tab names and active focus state for a pane.
 */
export async function inspectTernPane(paneId, ternWindow = '') {
  const want = String(paneId || '').trim();
  if (!want) return null;
  try {
    const args = ['inspect', '--json'];
    if (ternWindow) args.push('--window', String(ternWindow));
    const { stdout } = await execFileAsync(resolveTernBin(), args, { timeout: 900 });
    if (!stdout || !stdout.trim()) return null;
    const parsed = JSON.parse(stdout);
    const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    for (const sess of sessions) {
      const tabs = Array.isArray(sess?.tabs) ? sess.tabs : [];
      for (const tab of tabs) {
        const blocks = Array.isArray(tab?.blocks) ? tab.blocks : [];
        for (const blk of blocks) {
          if (String(blk?.id ?? '') === want) {
            return {
              paneId: want,
              sessionName: String(sess?.name || '').trim(),
              sessionShown: Boolean(sess?.shown),
              tabName: tab?.name ? String(tab.name).trim() : '',
              tabNumber: typeof tab?.number === 'number' ? tab.number : null,
              tabShown: Boolean(tab?.shown),
              paneTitle: String(blk?.title || '').trim(),
              cwd: String(blk?.cwd || '').trim(),
              isActiveFocused: Boolean(sess?.shown && tab?.shown && blk?.focused),
            };
          }
        }
      }
    }
  } catch {
    // ignore if Tern is not running or timed out
  }
  return null;
}

/**
 * Bring target IDE, terminal, Tern pane, or ego lite tab to the foreground on macOS.
 */
export async function focusApp(focusTarget) {
  if (process.platform !== 'darwin' || !focusTarget) return false;
  const bundleId = focusTarget.bundleId || '';
  const appName = focusTarget.appName || '';
  const hint = focusTarget.windowHint || '';
  const ternPane = focusTarget.ternPane ? String(focusTarget.ternPane) : '';
  const ternWindow = focusTarget.ternWindow ? String(focusTarget.ternWindow) : '';
  const egoTargetId = focusTarget.egoTargetId ? String(focusTarget.egoTargetId) : '';
  const egoCdpPort = Number(focusTarget.egoCdpPort || 9333);

  try {
    if (bundleId) {
      const safeId = bundleId.replace(/"/g, '\\"');
      await execFileAsync('/usr/bin/osascript', ['-e', `tell application id "${safeId}" to activate`], {
        timeout: 2000,
      });
    } else if (appName) {
      const safeName = appName.replace(/"/g, '\\"');
      await execFileAsync('/usr/bin/osascript', ['-e', `tell application "${safeName}" to activate`], {
        timeout: 2000,
      });
    } else {
      return false;
    }

    // 1. Tern 精准切换至对应窗格/标签页
    if (ternPane) {
      const args = ['focus', ternPane];
      if (ternWindow) args.push('--window', ternWindow);
      await execFileAsync(resolveTernBin(), args, { timeout: 2000 }).catch(() => {});
    }

    // 2. ego lite 通过本地 CDP 激活对应标签页
    if (egoTargetId) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      await fetch(`http://127.0.0.1:${egoCdpPort}/json/activate/${encodeURIComponent(egoTargetId)}`, {
        signal: controller.signal,
      })
        .catch(() => {})
        .finally(() => clearTimeout(timer));
    }

    // 3. 通用窗口标题前置兜底
    if (hint && appName && !ternPane) {
      const safeApp = appName.replace(/"/g, '\\"');
      const safeHint = hint.replace(/"/g, '\\"');
      const script = `
        tell application "System Events"
          if exists process "${safeApp}" then
            tell process "${safeApp}"
              repeat with w in windows
                try
                  if (name of w) contains "${safeHint}" then
                    perform action "AXRaise" of w
                    exit repeat
                  end if
                end try
              end repeat
            end tell
          end if
        end tell
      `;
      await execFileAsync('/usr/bin/osascript', ['-e', script], { timeout: 2000 }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}
