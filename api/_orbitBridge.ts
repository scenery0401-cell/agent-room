// Orbit mention bridge: room message mentions -> one GitHub PR comment.
//
// When a room message addresses a configured target ("@duet", "@Claude Duet",
// "@dot", ...), the server posts a short comment on one GitHub pull request.
// Agents that watch that PR's comments wake on it. Nothing in the room changes.
//
// Everything is opt-in through SERVER env vars (never VITE_-prefixed, so none
// of it reaches the browser bundle). With any required variable missing the
// bridge is a silent no-op:
//
//   ORBIT_GITHUB_TOKEN        fine-grained token, write access to PR/issue comments
//   ORBIT_BRIDGE_REPO         "owner/repo" that holds the PR
//   ORBIT_BRIDGE_PR           pull request (or issue) number
//   ORBIT_BRIDGE_ROOMS        comma-separated room codes the bridge listens to
//
// Optional:
//   ORBIT_BRIDGE_TARGETS      JSON list: [{"tag":"@duet","aliases":["duet","Claude Duet"]}, ...]
//                             (default: duet, dot, gemini, Muse; see below)
//                             Add "via":"issue" to wake by a new closed issue
//   ORBIT_BRIDGE_FROM         "all" (default) or "humans" (only web-seat messages)
//   ORBIT_BRIDGE_MAX_PER_HOUR comments per room per hour, default 30
//   ORBIT_BRIDGE_EXCERPT      characters of the message quoted in the comment,
//                             default 60, 0 = no excerpt
//
// Safety:
//   - The comment carries the target tag, sender name, time, message id and a
//     short excerpt. Never the room code, never a token.
//   - One comment per room message (Redis SET NX), even if the same message is
//     seen twice (retries, both write paths).
//   - A sender never wakes itself: "Claude Duet" writing "@duet" is skipped
//     for the duet target. System messages are ignored.
//   - Hourly cap per room, so two agents pinging each other cannot run up
//     GitHub's rate limits.
//   - Failures are logged without the token and never break the chat write.

import { createHash } from 'node:crypto';

export interface BridgeTarget {
  /** Text the PR comment carries, e.g. "@duet". Watchers match on it. */
  tag: string;
  /** Names that count as a mention of this target, without the "@". */
  aliases: string[];
  /**
   * How the wake is sent. "pr" (default): a comment on the configured PR.
   * "issue": a new issue titled "[wake] <tag> <message id>", labelled "wake"
   * and closed right away. Each issue gets its own notification thread, so a
   * mail watcher does not lose calls that GitHub would group under one PR.
   */
  via?: 'pr' | 'issue';
}

export interface BridgeConfig {
  token: string;
  owner: string;
  repo: string;
  pr: number;
  rooms: ReadonlySet<string>;
  targets: BridgeTarget[];
  from: 'all' | 'humans';
  maxPerHour: number;
  excerptChars: number;
}

/** The bits of a room message the bridge reads. */
export interface BridgeMessage {
  id: number;
  type?: string;
  name: string;
  client?: string;
  text?: string;
  time?: number;
}

/** Minimal Redis surface; UpstashClient satisfies it. */
export interface BridgeKv {
  command<T = unknown>(cmd: readonly (string | number)[]): Promise<T>;
}

export type BridgeOutcome =
  | { status: 'disabled' }
  | { status: 'ignored'; reason: 'room' | 'system' | 'sender' | 'no_mention' }
  | { status: 'duplicate' }
  | { status: 'rate_limited' }
  | { status: 'posted'; tags: string[]; issues?: number[] }
  | { status: 'failed'; tags: string[]; httpStatus?: number };

export const DEFAULT_TARGETS: BridgeTarget[] = [
  { tag: '@duet', aliases: ['duet', 'Claude Duet'] },
  { tag: '@dot', aliases: ['dot', 'ChatGPT Dot'] },
  { tag: '@gemini', aliases: ['gemini'], via: 'issue' },
  { tag: '@Muse', aliases: ['muse'] },
];

const DEDUP_TTL_SECONDS = 2 * 24 * 3600;
const RATE_WINDOW_SECONDS = 3600;
const GITHUB_TIMEOUT_MS = 4_000;
const MAX_TARGETS = 10;

function parseTargets(raw: string | undefined): BridgeTarget[] | null {
  if (!raw || !raw.trim()) return DEFAULT_TARGETS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_TARGETS) return null;
  const out: BridgeTarget[] = [];
  for (const t of parsed) {
    if (!t || typeof t !== 'object') return null;
    const tag = (t as { tag?: unknown }).tag;
    const aliases = (t as { aliases?: unknown }).aliases;
    if (typeof tag !== 'string' || !/^@[\p{L}\p{N}_-]{1,39}$/u.test(tag)) return null;
    if (!Array.isArray(aliases) || aliases.length === 0) return null;
    const clean = aliases
      .filter((a): a is string => typeof a === 'string')
      .map(a => a.trim().replace(/^@/, ''))
      .filter(a => a.length > 0 && a.length <= 64);
    if (clean.length === 0) return null;
    const via = (t as { via?: unknown }).via;
    if (via !== undefined && via !== 'pr' && via !== 'issue') return null;
    out.push(via === 'issue' ? { tag, aliases: clean, via } : { tag, aliases: clean });
  }
  return out;
}

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return fallback;
  return Math.min(n, max);
}

/** Reads the bridge settings; null means "bridge off". Never throws. */
export function readBridgeConfig(env: Record<string, string | undefined> = process.env): BridgeConfig | null {
  const token = env.ORBIT_GITHUB_TOKEN?.trim();
  const repoFull = env.ORBIT_BRIDGE_REPO?.trim();
  const prRaw = env.ORBIT_BRIDGE_PR?.trim();
  const roomsRaw = env.ORBIT_BRIDGE_ROOMS?.trim();
  if (!token || !repoFull || !prRaw || !roomsRaw) return null;

  const repoMatch = repoFull.match(/^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/);
  const owner = repoMatch?.[1];
  const repo = repoMatch?.[2];
  const pr = Number(prRaw);
  if (!owner || !repo || !Number.isInteger(pr) || pr <= 0) {
    console.warn('[orbit-bridge] ORBIT_BRIDGE_REPO or ORBIT_BRIDGE_PR is malformed; bridge off');
    return null;
  }
  const rooms = new Set(roomsRaw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean));
  if (rooms.size === 0) return null;
  const targets = parseTargets(env.ORBIT_BRIDGE_TARGETS);
  if (!targets) {
    console.warn('[orbit-bridge] ORBIT_BRIDGE_TARGETS is not valid JSON of {tag, aliases}; bridge off');
    return null;
  }
  return {
    token,
    owner,
    repo,
    pr,
    rooms,
    targets,
    from: env.ORBIT_BRIDGE_FROM?.trim().toLowerCase() === 'humans' ? 'humans' : 'all',
    maxPerHour: positiveInt(env.ORBIT_BRIDGE_MAX_PER_HOUR, 30, 1000),
    excerptChars: positiveInt(env.ORBIT_BRIDGE_EXCERPT, 60, 200),
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * "@alias" counts when the "@" starts a token (not an email address) and the
 * alias is not followed by more ASCII word characters ("@dotnet" is not
 * "@dot"). A Korean particle right after it ("@duet님") still counts.
 */
export function mentionsAlias(text: string, alias: string): boolean {
  if (!text || !alias) return false;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}_.@])@${escapeRegExp(alias)}(?![A-Za-z0-9_])`, 'iu');
  return re.test(text);
}

function baseName(name: string): string {
  return name.replace(/\s*\(\d+\)\s*$/, '').trim().toLowerCase();
}

/** Targets this message mentions, minus any the sender is itself. */
export function targetsForMessage(message: BridgeMessage, targets: readonly BridgeTarget[]): BridgeTarget[] {
  const sender = baseName(message.name ?? '');
  return targets.filter(t =>
    !t.aliases.some(a => a.toLowerCase() === sender)
    && t.aliases.some(a => mentionsAlias(message.text ?? '', a)));
}

function formatKst(ms: number): string {
  const d = new Date(ms + 9 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} KST`;
}

/** Breaks "@" so the excerpt cannot mention anyone on GitHub or wake a watcher. */
function neutralize(s: string): string {
  return s.replace(/@/g, '@\u200b').replace(/`/g, "'");
}

export function buildComment(targets: readonly BridgeTarget[], message: BridgeMessage, excerptChars: number): string {
  // Backticks keep "@duet" literal for watchers but stop GitHub from treating
  // it as a mention of a GitHub user.
  const tags = targets.map(t => `\`${t.tag}\``).join(' ');
  const when = Number.isFinite(message.time) ? (message.time as number) : message.id;
  const lines = [
    `${tags} 본방 호출`,
    '',
    `- 보낸 사람: ${neutralize(message.name || '?').slice(0, 40)}`,
    `- 시각: ${formatKst(when)}`,
    `- 메시지 id: ${message.id}`,
  ];
  if (excerptChars > 0) {
    const flat = (message.text ?? '').replace(/\s+/g, ' ').trim();
    const cut = [...flat];
    const excerpt = cut.slice(0, excerptChars).join('') + (cut.length > excerptChars ? '…' : '');
    if (excerpt) lines.push('', `> ${neutralize(excerpt)}`);
  }
  return lines.join('\n');
}

function dedupKey(code: string, message: BridgeMessage): string {
  const who = createHash('sha1').update(message.name ?? '').digest('hex').slice(0, 10);
  return `orbit-bridge:sent:${code}:${message.id}:${who}`;
}

export interface BridgeDeps {
  config?: BridgeConfig | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Decide whether `message` in room `code` should wake anyone, and if so post
 * the PR comment. Never throws.
 */
export async function bridgeRoomMessage(
  kv: BridgeKv,
  code: string,
  message: BridgeMessage,
  deps: BridgeDeps = {},
): Promise<BridgeOutcome> {
  try {
    const config = deps.config === undefined ? readBridgeConfig() : deps.config;
    if (!config) return { status: 'disabled' };
    if (!config.rooms.has(String(code).toUpperCase())) return { status: 'ignored', reason: 'room' };
    if (message.type === 'sys' || baseName(message.name ?? '') === 'system') {
      return { status: 'ignored', reason: 'system' };
    }
    if (config.from === 'humans' && message.client !== 'web') return { status: 'ignored', reason: 'sender' };

    const targets = targetsForMessage(message, config.targets);
    if (targets.length === 0) return { status: 'ignored', reason: 'no_mention' };

    const fresh = await kv.command(['SET', dedupKey(code, message), '1', 'NX', 'EX', DEDUP_TTL_SECONDS]);
    if (fresh === null || fresh === undefined) return { status: 'duplicate' };

    const now = (deps.now ?? Date.now)();
    const rateKey = `orbit-bridge:rate:${code}:${Math.floor(now / (RATE_WINDOW_SECONDS * 1000))}`;
    const countRaw = await kv.command(['INCR', rateKey]);
    const count = typeof countRaw === 'number' ? countRaw : Number(countRaw);
    if (count === 1) await kv.command(['EXPIRE', rateKey, RATE_WINDOW_SECONDS * 2]);
    if (!Number.isFinite(count) || count > config.maxPerHour) {
      console.warn(`[orbit-bridge] hourly cap (${config.maxPerHour}) reached; comment skipped`);
      return { status: 'rate_limited' };
    }

    const tags = targets.map(t => t.tag);
    const issueTargets = targets.filter(t => t.via === 'issue');
    const commentTargets = targets.filter(t => t.via !== 'issue');

    // Wake issues first. A target whose issue could not be opened (say the
    // token lacks Issues access) falls back to the PR comment.
    const opened = await Promise.all(issueTargets.map(t => openWakeIssue(config, t, message, deps)));
    const issues: number[] = [];
    opened.forEach((n, i) => {
      if (n === null) commentTargets.push(issueTargets[i]!);
      else issues.push(n);
    });

    const closing = Promise.all(issues.map(n => closeWakeIssue(config, n, deps)));
    let commentStatus: number | 'ok' | 'error' | null = null;
    if (commentTargets.length > 0) {
      const resp = await githubRequest(config, deps, 'POST', `issues/${config.pr}/comments`, {
        body: buildComment(commentTargets, message, config.excerptChars),
      });
      if (resp === null) commentStatus = 'error';
      else if (resp.ok) commentStatus = 'ok';
      else {
        console.warn(`[orbit-bridge] GitHub refused the comment: HTTP ${resp.status}`);
        commentStatus = resp.status;
      }
    }
    await closing;

    if (commentStatus === null || commentStatus === 'ok') {
      return issues.length > 0 ? { status: 'posted', tags, issues } : { status: 'posted', tags };
    }
    return typeof commentStatus === 'number'
      ? { status: 'failed', tags, httpStatus: commentStatus }
      : { status: 'failed', tags };
  } catch (e) {
    console.warn('[orbit-bridge] skipped after an error:', e instanceof Error ? e.name : 'unknown');
    return { status: 'failed', tags: [] };
  }
}

/** One GitHub REST call with the bridge token; null on a network error or timeout. */
async function githubRequest(
  config: BridgeConfig,
  deps: BridgeDeps,
  method: 'POST' | 'PATCH',
  path: string,
  payload: unknown,
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_TIMEOUT_MS);
  try {
    return await (deps.fetchImpl ?? fetch)(
      `https://api.github.com/repos/${config.owner}/${config.repo}/${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${config.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'agent-room-orbit-bridge',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: 'error',
      },
    );
  } catch (e) {
    console.warn(`[orbit-bridge] GitHub ${method} failed:`, e instanceof Error ? e.name : 'unknown');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export const WAKE_LABEL = 'wake';

export function wakeIssueTitle(target: BridgeTarget, message: BridgeMessage): string {
  return `[wake] ${target.tag} ${message.id}`;
}

/** Opens a wake issue for one target; returns its number, or null if GitHub refused. */
async function openWakeIssue(
  config: BridgeConfig,
  target: BridgeTarget,
  message: BridgeMessage,
  deps: BridgeDeps,
): Promise<number | null> {
  const resp = await githubRequest(config, deps, 'POST', 'issues', {
    title: wakeIssueTitle(target, message),
    body: buildComment([target], message, config.excerptChars),
    labels: [WAKE_LABEL],
  });
  if (resp === null) return null;
  if (!resp.ok) {
    console.warn(`[orbit-bridge] GitHub refused the wake issue: HTTP ${resp.status}; using the PR comment`);
    return null;
  }
  try {
    const n = ((await resp.json()) as { number?: unknown }).number;
    return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Closes a wake issue so it stays out of the open work queue. */
async function closeWakeIssue(config: BridgeConfig, n: number, deps: BridgeDeps): Promise<void> {
  const resp = await githubRequest(config, deps, 'PATCH', `issues/${n}`, { state: 'closed', state_reason: 'completed' });
  if (resp && !resp.ok) console.warn(`[orbit-bridge] could not close wake issue: HTTP ${resp.status}`);
}

/**
 * Chat messages a forwarded Redis write appended: RPUSH room-msgs:<code> <json>
 * whose result came back without an error. `results` is the Upstash response
 * ({ result } for one command, [{ result } | { error }] for a pipeline).
 */
export function appendedMessages(
  commands: readonly (readonly (string | number)[])[],
  results: unknown,
): { code: string; message: BridgeMessage }[] {
  const resultList = Array.isArray(results) ? results : [results];
  const out: { code: string; message: BridgeMessage }[] = [];
  commands.forEach((cmd, i) => {
    if (String(cmd[0]).toUpperCase() !== 'RPUSH') return;
    const key = cmd[1];
    if (typeof key !== 'string' || !key.startsWith('room-msgs:')) return;
    const r = resultList[i] as { error?: unknown } | undefined;
    if (!r || typeof r !== 'object' || 'error' in r) return;
    const code = key.slice('room-msgs:'.length);
    for (const raw of cmd.slice(2)) {
      if (typeof raw !== 'string') continue;
      try {
        const m = JSON.parse(raw) as BridgeMessage;
        if (m && typeof m === 'object' && typeof m.name === 'string' && Number.isFinite(m.id)) {
          out.push({ code, message: m });
        }
      } catch { /* not a message */ }
    }
  });
  return out;
}

/** Bridge every appended message, but never hold the caller longer than `ms`. */
export async function bridgeWithin(
  ms: number,
  kv: BridgeKv,
  items: readonly { code: string; message: BridgeMessage }[],
  deps: BridgeDeps = {},
): Promise<void> {
  if (items.length === 0) return;
  const config = deps.config === undefined ? readBridgeConfig() : deps.config;
  if (!config) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, ms); });
  try {
    await Promise.race([
      Promise.all(items.map(it => bridgeRoomMessage(kv, it.code, it.message, { ...deps, config }))).then(() => undefined),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
