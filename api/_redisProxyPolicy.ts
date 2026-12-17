// Allowlist for the browser → Upstash proxy (`/api/redis`).
//
// The web app used to talk to Upstash straight from the browser with a
// VITE_-prefixed REST token baked into the bundle, so any visitor held the
// full token (FLUSHALL, KEYS, arbitrary EVAL, every key in the database).
// The proxy keeps the token on the server and only forwards the commands the
// web client actually sends, on the key prefixes it actually touches, plus
// EVAL of the exact Lua scripts that ship in `@agent-room/upstash-client`.
// Anything else is rejected before it reaches Redis.

import {
  CAS_SCRIPT,
  DOC_CAS_SCRIPT,
  DOC_DELETE_SCRIPT,
  GUARDED_CAS_SCRIPT,
  TASK_NOTIFICATION_SCRIPT,
} from '@agent-room/upstash-client';

export type RedisArg = string | number;
export type RedisCommand = RedisArg[];

/** Key prefixes the web client reads or writes. Server-only data (webhook
 * secrets, send idempotency, waitlist) is deliberately absent. */
export const ALLOWED_KEY_PREFIXES: readonly string[] = [
  'room:',
  'room-msgs:',
  'room-msg-count:',
  'room-report:',
  'room-doc:',
  'room-doc-revs:',
  'room-docs-active:',
  'room-docs-index:',
  'room-docs-meta:',
  'task-board:',
  'turn-state:',
];

/** Commands with a single key in position 1. */
const SINGLE_KEY_COMMANDS = new Set([
  'GET', 'SET', 'EXPIRE', 'EXPIREAT', 'INCR',
  'HSET', 'HDEL', 'HVALS',
  'LLEN', 'LRANGE', 'LTRIM', 'RPUSH',
  'SADD', 'SREM', 'SCARD', 'SISMEMBER', 'SMEMBERS',
]);

const ALLOWED_SCRIPTS: ReadonlySet<string> = new Set([
  CAS_SCRIPT,
  GUARDED_CAS_SCRIPT,
  TASK_NOTIFICATION_SCRIPT,
  DOC_CAS_SCRIPT,
  DOC_DELETE_SCRIPT,
]);

export const MAX_PIPELINE_COMMANDS = 64;
const MAX_KEY_LENGTH = 512;

export class ProxyPolicyError extends Error {}

function isArg(v: unknown): v is RedisArg {
  return typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
}

export function isAllowedKey(key: unknown): boolean {
  return typeof key === 'string'
    && key.length <= MAX_KEY_LENGTH
    && ALLOWED_KEY_PREFIXES.some((p) => key.startsWith(p) && key.length > p.length);
}

/** Throws ProxyPolicyError when the command may not be forwarded. */
export function assertAllowedCommand(cmd: unknown): asserts cmd is RedisCommand {
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every(isArg)) {
    throw new ProxyPolicyError('command must be a non-empty array of strings/numbers');
  }
  const name = String(cmd[0]).toUpperCase();

  if (SINGLE_KEY_COMMANDS.has(name)) {
    if (cmd.length < 2 || !isAllowedKey(cmd[1])) throw new ProxyPolicyError(`key not allowed for ${name}`);
    return;
  }
  if (name === 'DEL') {
    const keys = cmd.slice(1);
    if (keys.length === 0 || !keys.every(isAllowedKey)) throw new ProxyPolicyError('key not allowed for DEL');
    return;
  }
  if (name === 'EVAL') {
    const script = cmd[1];
    if (typeof script !== 'string' || !ALLOWED_SCRIPTS.has(script)) throw new ProxyPolicyError('script not allowed');
    const numKeys = Number(cmd[2]);
    if (!Number.isInteger(numKeys) || numKeys < 0 || numKeys > 16 || cmd.length < 3 + numKeys) {
      throw new ProxyPolicyError('invalid EVAL key count');
    }
    if (!cmd.slice(3, 3 + numKeys).every(isAllowedKey)) throw new ProxyPolicyError('key not allowed for EVAL');
    return;
  }
  throw new ProxyPolicyError(`command not allowed: ${name}`);
}

export function assertAllowedPipeline(cmds: unknown): asserts cmds is RedisCommand[] {
  if (!Array.isArray(cmds) || cmds.length === 0 || cmds.length > MAX_PIPELINE_COMMANDS) {
    throw new ProxyPolicyError(`pipeline must hold 1-${MAX_PIPELINE_COMMANDS} commands`);
  }
  for (const c of cmds) assertAllowedCommand(c);
}
