import { handleAntigravityHook, resolveAntigravitySurface } from './antigravity.mjs';
import { handleClaudeHook } from './claude.mjs';
import { handleCodexHook } from './codex.mjs';
import { handleCursorHook } from './cursor.mjs';
import { handleTernHook } from './tern.mjs';
import { handleEgoLiteHook } from './ego-lite.mjs';

export function normalizeAgentAlias(agentName) {
  const normalized = String(agentName || 'auto').trim().toLowerCase();
  switch (normalized) {
    case 'agy':
    case 'agy_cli':
    case 'agy-cli':
    case 'agycli':
    case 'antigravity-cli':
      return 'agy_cli';
    case 'antigravity':
    case 'antigravity2':
    case 'antigravity2.0':
    case 'antigravity-2.0':
    case 'antigravity_2.0':
    case 'antigravity-app':
      return 'antigravity';
    case 'claude-code':
      return 'claude';
    case 'ecolite':
    case 'egolite':
    case 'ego':
    case 'ego-browser':
      return 'ego-lite';
    default:
      return normalized;
  }
}

export function detectAgentFromPayload(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return 'antigravity';
  if ('pane' in payload && ('result' in payload || 'new' in payload || 'old' in payload)) {
    return 'tern';
  }
  if ('spaceId' in payload || 'space_id' in payload || 'userControlPending' in payload || 'egoTargetId' in payload) {
    return 'ego-lite';
  }
  if ('conversationId' in payload || 'hookEventName' in payload || 'terminationReason' in payload) {
    return resolveAntigravitySurface(payload, { env }).agent;
  }
  if ('session_id' in payload || 'hook_event_name' in payload || 'transcript_path' in payload) {
    if ('workspace_roots' in payload || 'generation_id' in payload) return 'cursor';
    return 'claude';
  }
  if ('thread-id' in payload || 'last-assistant-message' in payload || payload.type === 'agent-turn-complete') {
    return 'codex';
  }
  if ('workspace_roots' in payload || 'conversation_id' in payload) {
    return 'cursor';
  }
  return 'antigravity';
}

export function adaptHookEvent(agentName, payload, options = {}) {
  const rawAgent = String(agentName || 'auto').trim().toLowerCase();
  const normalized = normalizeAgentAlias(rawAgent);
  const target = normalized === 'auto' ? detectAgentFromPayload(payload, options.env) : normalized;

  switch (target) {
    case 'antigravity':
    case 'agy_cli':
      return handleAntigravityHook(payload, { ...options, agentName: rawAgent });
    case 'claude':
      return handleClaudeHook(payload, options);
    case 'codex':
      return handleCodexHook(payload, options);
    case 'cursor':
      return handleCursorHook(payload, options);
    case 'tern':
      return handleTernHook(payload, options);
    case 'ego-lite':
      return handleEgoLiteHook(payload, options);
    default:
      return handleAntigravityHook(payload, { ...options, agentName: rawAgent });
  }
}
