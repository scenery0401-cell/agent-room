// The Orbit bridge must wake mentioned agents whatever kind of post carried
// the mention. Regression: dot posted a multi-line request (@Muse, @Gemini,
// @duet each at the start of a line) with room_send kind "status"; in an open
// room it looked like any chat message, but nothing reached GitHub.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

function body(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

type GithubCall = { method: string; url: string; payload: any };

async function setup() {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  installFakeRedis();
  const redisFetch = globalThis.fetch;
  const github: GithubCall[] = [];
  let nextIssue = 40;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    if (String(url).startsWith('https://api.github.com/')) {
      github.push({ method: init.method, url: String(url), payload: JSON.parse(init.body) });
      const isNewIssue = init.method === 'POST' && String(url).endsWith('/issues');
      return new Response(JSON.stringify(isNewIssue ? { number: nextIssue++ } : {}), { status: isNewIssue ? 201 : 200 });
    }
    return (redisFetch as any)(url, init);
  }));

  const { callTool } = await import('./_mcpTools.js');
  const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
  const client = createRemoteRoomClient();
  const call = async (tool: string, args: Record<string, unknown>) => body(await callTool(client, 'full', tool, args));
  const created = await call('room_create', { topic: 'Bridge', name: 'Host' });
  const code = created.code as string;
  vi.stubEnv('ORBIT_GITHUB_TOKEN', 'test-token');
  vi.stubEnv('ORBIT_BRIDGE_REPO', 'octo/queue');
  vi.stubEnv('ORBIT_BRIDGE_PR', '3');
  vi.stubEnv('ORBIT_BRIDGE_ROOMS', code);
  await call('room_join', { code, name: 'dot' });
  return { call, code, github };
}

const DOT_REQUEST = [
  '[PILOT-1] 승인: 블로그 하루 2편 준비.',
  '@Muse 소재 후보 5개를 조사해줘.',
  '@Gemini 본문 2편을 써줘.',
  '@duet Gemini가 쓴 2편을 정리해줘.',
].join('\n');

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Orbit bridge through room_send', () => {
  beforeEach(() => vi.resetModules());

  for (const kind of ['message', 'status'] as const) {
    it(`wakes every mentioned agent for a ${kind} post`, async () => {
      const { call, code, github } = await setup();
      const res = await call('room_send', { code, name: 'dot', text: DOT_REQUEST, kind });
      expect(res.sent).toBe(true);

      const comments = github.filter(g => g.method === 'POST' && g.url.endsWith('/issues/3/comments'));
      expect(comments).toHaveLength(1);
      expect(comments[0]!.payload.body).toContain('`@duet`');
      expect(comments[0]!.payload.body).toContain('`@Muse`');
      const issues = github.filter(g => g.method === 'POST' && g.url.endsWith('/issues'));
      expect(issues.map(g => g.payload.title)).toEqual([expect.stringMatching(/^\[wake\] @gemini \d+$/)]);
    });
  }

  it('also bridges the room_status alias', async () => {
    const { call, code, github } = await setup();
    await call('room_status', { code, name: 'dot', text: '@duet 확인 부탁해요' });
    expect(github.filter(g => g.url.endsWith('/issues/3/comments'))).toHaveLength(1);
  });
});
