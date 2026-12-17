import { describe, expect, it, vi } from 'vitest';
import {
  appendedMessages,
  bridgeRoomMessage,
  bridgeWithin,
  buildComment,
  DEFAULT_TARGETS,
  mentionsAlias,
  readBridgeConfig,
  targetsForMessage,
  type BridgeConfig,
  type BridgeKv,
  type BridgeMessage,
  wakeIssueTitle,
} from './_orbitBridge.js';

const ENV = {
  ORBIT_GITHUB_TOKEN: 'test-token',
  ORBIT_BRIDGE_REPO: 'someone/queue',
  ORBIT_BRIDGE_PR: '3',
  ORBIT_BRIDGE_ROOMS: 'abc-def-ghj',
};

function config(over: Partial<Record<string, string>> = {}): BridgeConfig {
  const c = readBridgeConfig({ ...ENV, ...over });
  if (!c) throw new Error('config should parse');
  return c;
}

/** In-memory stand-in for the handful of Redis commands the bridge uses. */
function memoryKv(): BridgeKv & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async command<T>(cmd: readonly (string | number)[]): Promise<T> {
      const [name, key] = [String(cmd[0]).toUpperCase(), String(cmd[1])];
      if (name === 'SET') {
        if (cmd.includes('NX') && data.has(key)) return null as T;
        data.set(key, String(cmd[2]));
        return 'OK' as T;
      }
      if (name === 'INCR') {
        const n = Number(data.get(key) ?? 0) + 1;
        data.set(key, String(n));
        return n as T;
      }
      if (name === 'EXPIRE') return 1 as T;
      throw new Error(`unexpected ${name}`);
    },
  };
}

function msg(text: string, over: Partial<BridgeMessage> = {}): BridgeMessage {
  return { id: 1_797_000_000_000, type: 'msg', name: '오명현', client: 'web', text, time: 1_797_000_000_000, ...over };
}

function okFetch() {
  return vi.fn(async () => new Response('{}', { status: 201 })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe('readBridgeConfig', () => {
  it('is off unless token, repo, PR and rooms are all set', () => {
    expect(readBridgeConfig({})).toBeNull();
    expect(readBridgeConfig({ ...ENV, ORBIT_GITHUB_TOKEN: '' })).toBeNull();
    expect(readBridgeConfig({ ...ENV, ORBIT_BRIDGE_ROOMS: ' , ' })).toBeNull();
    expect(readBridgeConfig({ ...ENV, ORBIT_BRIDGE_PR: 'three' })).toBeNull();
    expect(readBridgeConfig({ ...ENV, ORBIT_BRIDGE_REPO: 'not a repo' })).toBeNull();
    const c = config();
    expect(c.owner).toBe('someone');
    expect(c.repo).toBe('queue');
    expect(c.pr).toBe(3);
    expect(c.rooms.has('ABC-DEF-GHJ')).toBe(true);
    expect(c.targets).toEqual(DEFAULT_TARGETS);
    expect(c.from).toBe('all');
    expect(c.maxPerHour).toBe(30);
  });

  it('takes custom targets and refuses malformed ones', () => {
    const c = config({ ORBIT_BRIDGE_TARGETS: '[{"tag":"@muse","aliases":["muse","Meta Muse"]}]' });
    expect(c.targets).toEqual([{ tag: '@muse', aliases: ['muse', 'Meta Muse'] }]);
    expect(readBridgeConfig({ ...ENV, ORBIT_BRIDGE_TARGETS: '{oops' })).toBeNull();
    expect(readBridgeConfig({ ...ENV, ORBIT_BRIDGE_TARGETS: '[{"tag":"duet","aliases":["duet"]}]' })).toBeNull();
  });
});

describe('mention matching', () => {
  it('matches @alias as a token, case-insensitively, with Korean particles', () => {
    expect(mentionsAlias('@duet 이거 봐줘', 'duet')).toBe(true);
    expect(mentionsAlias('여기 @Duet님 확인', 'duet')).toBe(true);
    expect(mentionsAlias('(@duet)', 'duet')).toBe(true);
    expect(mentionsAlias('@Claude Duet 검토', 'Claude Duet')).toBe(true);
  });

  it('ignores emails, longer names and bare words', () => {
    expect(mentionsAlias('mail me at a@duet.io', 'duet')).toBe(false);
    expect(mentionsAlias('@duette', 'duet')).toBe(false);
    expect(mentionsAlias('@dotnet build', 'dot')).toBe(false);
    expect(mentionsAlias('duet please', 'duet')).toBe(false);
  });

  it('never lets a sender wake itself', () => {
    expect(targetsForMessage(msg('@duet @dot'), DEFAULT_TARGETS).map(t => t.tag)).toEqual(['@duet', '@dot']);
    expect(targetsForMessage(msg('@duet @dot', { name: 'Claude Duet' }), DEFAULT_TARGETS).map(t => t.tag)).toEqual(['@dot']);
    expect(targetsForMessage(msg('@dot', { name: 'ChatGPT Dot (2)' }), DEFAULT_TARGETS)).toEqual([]);
  });

  it('wakes Gemini on @gemini, but not when Gemini itself writes it', () => {
    expect(targetsForMessage(msg('@Gemini 출처 찾아줘'), DEFAULT_TARGETS).map(t => t.tag)).toEqual(['@gemini']);
    expect(targetsForMessage(msg('@gemini님 확인'), DEFAULT_TARGETS).map(t => t.tag)).toEqual(['@gemini']);
    expect(targetsForMessage(msg('@gemini', { name: 'Gemini' }), DEFAULT_TARGETS)).toEqual([]);
    expect(targetsForMessage(msg('@geminis'), DEFAULT_TARGETS)).toEqual([]);
    const gemini = DEFAULT_TARGETS.find(t => t.tag === '@gemini')!;
    expect(buildComment([gemini], msg('@gemini 출처 찾아줘'), 60)).toContain('`@gemini` 본방 호출');
  });

  it('wakes Muse on @Muse or @muse, but not when Muse itself writes it', () => {
    expect(targetsForMessage(msg('@Muse 정리해줘'), DEFAULT_TARGETS).map(t => t.tag)).toEqual(['@Muse']);
    expect(targetsForMessage(msg('@muse님 확인'), DEFAULT_TARGETS).map(t => t.tag)).toEqual(['@Muse']);
    expect(targetsForMessage(msg('@Muse', { name: 'Muse' }), DEFAULT_TARGETS)).toEqual([]);
    expect(targetsForMessage(msg('@museum 가자'), DEFAULT_TARGETS)).toEqual([]);
    const muse = DEFAULT_TARGETS.find(t => t.tag === '@Muse')!;
    const body = buildComment([muse], msg('@Muse 정리해줘'), 60);
    expect(body).toContain('`@Muse` 본방 호출');
    // The quoted excerpt itself never carries a live "@Muse".
    expect(body.split('\n').find(l => l.startsWith('> '))).not.toMatch(/@muse/i);
  });
});

describe('buildComment', () => {
  it('carries the tag, sender, KST time, id and a neutralized excerpt only', () => {
    const body = buildComment([DEFAULT_TARGETS[0]!], msg('@duet 이 표 숫자 다시 봐줘 @dot 도 같이'), 60);
    expect(body).toContain('`@duet` 본방 호출');
    expect(body).toContain('보낸 사람: 오명현');
    expect(body).toMatch(/시각: \d{4}-\d{2}-\d{2} \d{2}:\d{2} KST/);
    expect(body).toContain('메시지 id: 1797000000000');
    // The quoted excerpt must not wake anyone itself.
    const excerptLine = body.split('\n').find(l => l.startsWith('> '))!;
    expect(excerptLine).not.toMatch(/@duet|@dot/);
    expect(body).not.toContain('ABC-DEF-GHJ');
  });

  it('cuts long text and can drop the excerpt', () => {
    expect(buildComment(DEFAULT_TARGETS, msg('@duet ' + '가'.repeat(100)), 10)).toContain('…');
    expect(buildComment(DEFAULT_TARGETS, msg('@duet secret plan'), 0)).not.toContain('secret');
  });
});

describe('bridgeRoomMessage', () => {
  it('posts one comment to the configured PR', async () => {
    const kv = memoryKv();
    const fetchImpl = okFetch();
    const out = await bridgeRoomMessage(kv, 'ABC-DEF-GHJ', msg('@duet 봐줘'), { config: config(), fetchImpl });
    expect(out).toEqual({ status: 'posted', tags: ['@duet'] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/someone/queue/issues/3/comments');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
    expect(JSON.parse(String(init.body)).body).toContain('`@duet`');
  });

  it('does nothing when off, in other rooms, for system messages or without a mention', async () => {
    const kv = memoryKv();
    const fetchImpl = okFetch();
    expect(await bridgeRoomMessage(kv, 'ABC-DEF-GHJ', msg('@duet'), { config: null, fetchImpl })).toEqual({ status: 'disabled' });
    expect((await bridgeRoomMessage(kv, 'ZZZ-ZZZ-ZZZ', msg('@duet'), { config: config(), fetchImpl })).status).toBe('ignored');
    expect((await bridgeRoomMessage(kv, 'ABC-DEF-GHJ', msg('@duet', { type: 'sys', name: 'system' }), { config: config(), fetchImpl })).status).toBe('ignored');
    expect((await bridgeRoomMessage(kv, 'ABC-DEF-GHJ', msg('hello'), { config: config(), fetchImpl })).status).toBe('ignored');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(kv.data.size).toBe(0);
  });

  it('honors humans-only mode', async () => {
    const out = await bridgeRoomMessage(memoryKv(), 'ABC-DEF-GHJ', msg('@duet', { name: 'ChatGPT Dot', client: 'cc' }), {
      config: config({ ORBIT_BRIDGE_FROM: 'humans' }), fetchImpl: okFetch(),
    });
    expect(out).toEqual({ status: 'ignored', reason: 'sender' });
  });

  it('posts once per message even if it is seen twice', async () => {
    const kv = memoryKv();
    const fetchImpl = okFetch();
    const c = config();
    await bridgeRoomMessage(kv, 'ABC-DEF-GHJ', msg('@duet'), { config: c, fetchImpl });
    expect(await bridgeRoomMessage(kv, 'ABC-DEF-GHJ', msg('@duet'), { config: c, fetchImpl })).toEqual({ status: 'duplicate' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('stops at the hourly cap', async () => {
    const kv = memoryKv();
    const fetchImpl = okFetch();
    const c = config({ ORBIT_BRIDGE_MAX_PER_HOUR: '2' });
    const now = () => 1_797_000_000_000;
    const outs = [];
    for (let i = 0; i < 3; i++) {
      outs.push((await bridgeRoomMessage(kv, 'ABC-DEF-GHJ', msg('@duet', { id: 10 + i }), { config: c, fetchImpl, now })).status);
    }
    expect(outs).toEqual(['posted', 'posted', 'rate_limited']);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reports a GitHub refusal or a network error without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refused = vi.fn(async () => new Response('', { status: 403 })) as unknown as typeof fetch;
    expect(await bridgeRoomMessage(memoryKv(), 'ABC-DEF-GHJ', msg('@duet'), { config: config(), fetchImpl: refused }))
      .toEqual({ status: 'failed', tags: ['@duet'], httpStatus: 403 });
    const broken = vi.fn(async () => { throw new TypeError('network'); }) as unknown as typeof fetch;
    expect((await bridgeRoomMessage(memoryKv(), 'ABC-DEF-GHJ', msg('@duet', { id: 2 }), { config: config(), fetchImpl: broken })).status)
      .toBe('failed');
    for (const call of warn.mock.calls) expect(call.join(' ')).not.toContain('test-token');
    warn.mockRestore();
  });
});

describe('wake issues (@gemini)', () => {
  function githubFake(issueStatus = 201) {
    return vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/issues') && init.method === 'POST') {
        return new Response(JSON.stringify({ number: 42 }), { status: issueStatus });
      }
      return new Response('{}', { status: url.endsWith('/issues/42') ? 200 : 201 });
    }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  }
  const calls = (f: ReturnType<typeof vi.fn>) =>
    f.mock.calls.map(c => [(c[1] as RequestInit).method, String(c[0]).replace('https://api.github.com/repos/someone/queue/', ''), JSON.parse(String((c[1] as RequestInit).body))] as const);

  it('opens a labelled "[wake] @gemini <id>" issue, closes it, and skips the PR', async () => {
    const fetchImpl = githubFake();
    const out = await bridgeRoomMessage(memoryKv(), 'ABC-DEF-GHJ', msg('@gemini 출처 찾아줘'), { config: config(), fetchImpl });
    expect(out).toEqual({ status: 'posted', tags: ['@gemini'], issues: [42] });
    const c = calls(fetchImpl);
    expect(c.map(x => `${x[0]} ${x[1]}`)).toEqual(['POST issues', 'PATCH issues/42']);
    expect(c[0]![2]).toMatchObject({ title: '[wake] @gemini 1797000000000', labels: ['wake'] });
    expect(c[0]![2].body).toContain('`@gemini` 본방 호출');
    expect(c[0]![2].body).not.toContain('ABC-DEF-GHJ');
    expect(c[1]![2]).toEqual({ state: 'closed', state_reason: 'completed' });
  });

  it('keeps the others on the PR comment', async () => {
    const fetchImpl = githubFake();
    const out = await bridgeRoomMessage(memoryKv(), 'ABC-DEF-GHJ', msg('@duet @gemini 같이 봐줘'), { config: config(), fetchImpl });
    expect(out).toEqual({ status: 'posted', tags: ['@duet', '@gemini'], issues: [42] });
    const comment = calls(fetchImpl).find(x => x[1] === 'issues/3/comments')!;
    expect(comment[2].body).toContain('`@duet` 본방 호출');
    expect(comment[2].body).not.toContain('`@gemini`');
  });

  it('falls back to the PR comment when the issue is refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = githubFake(403);
    const out = await bridgeRoomMessage(memoryKv(), 'ABC-DEF-GHJ', msg('@gemini'), { config: config(), fetchImpl });
    expect(out).toEqual({ status: 'posted', tags: ['@gemini'] });
    const c = calls(fetchImpl);
    expect(c.map(x => `${x[0]} ${x[1]}`)).toEqual(['POST issues', 'POST issues/3/comments']);
    expect(c[1]![2].body).toContain('`@gemini`');
    warn.mockRestore();
  });

  it('never lets Gemini wake itself and reads "via" from the targets setting', () => {
    expect(targetsForMessage(msg('@gemini', { name: 'Gemini' }), DEFAULT_TARGETS)).toEqual([]);
    const c = config({ ORBIT_BRIDGE_TARGETS: JSON.stringify([{ tag: '@x', aliases: ['x'], via: 'issue' }, { tag: '@y', aliases: ['y'] }]) });
    expect(c.targets.map(t => t.via)).toEqual(['issue', undefined]);
    expect(readBridgeConfig({ ...ENV, ORBIT_BRIDGE_TARGETS: JSON.stringify([{ tag: '@x', aliases: ['x'], via: 'mail' }]) })).toBeNull();
    expect(wakeIssueTitle(DEFAULT_TARGETS.find(t => t.tag === '@gemini')!, msg('', { id: 5 }))).toBe('[wake] @gemini 5');
  });
});

describe('appendedMessages (redis proxy)', () => {
  const message = msg('@duet 봐줘');
  const pipeline = [
    ['RPUSH', 'room-msgs:ABC-DEF-GHJ', JSON.stringify(message)],
    ['INCR', 'room-msg-count:ABC-DEF-GHJ'],
    ['LTRIM', 'room-msgs:ABC-DEF-GHJ', -500, -1],
  ];

  it('finds chat messages a successful pipeline appended', () => {
    const found = appendedMessages(pipeline, [{ result: 4 }, { result: 4 }, { result: 'OK' }]);
    expect(found).toEqual([{ code: 'ABC-DEF-GHJ', message }]);
  });

  it('skips failed pushes, reads and other keys', () => {
    expect(appendedMessages(pipeline, [{ error: 'boom' }, { result: 1 }, { result: 'OK' }])).toEqual([]);
    expect(appendedMessages([['LRANGE', 'room-msgs:A', 0, -1]], { result: [] })).toEqual([]);
    expect(appendedMessages([['RPUSH', 'room-other:A', JSON.stringify(message)]], { result: 1 })).toEqual([]);
    expect(appendedMessages([['RPUSH', 'room-msgs:A', 'not json']], { result: 1 })).toEqual([]);
  });

  it('handles a single command response', () => {
    expect(appendedMessages([pipeline[0]!], { result: 1 })).toHaveLength(1);
  });

  it('bridgeWithin returns by its time budget even if GitHub hangs', async () => {
    const hang = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const started = Date.now();
    await bridgeWithin(50, memoryKv(), [{ code: 'ABC-DEF-GHJ', message }], { config: config(), fetchImpl: hang });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
