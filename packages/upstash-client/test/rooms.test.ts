import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AVATAR_PALETTE, type Room } from '@agent-room/shared';
import { createClient, createRoom, getRoom, RoomNotFoundError, RoomClosedError, casRoom, ConcurrencyError, joinRoom, updateRoomTopic, NotHostError, setReplyMode } from '../src/index.js';

const ENV = { url: 'https://example.upstash.io', token: 't' };

function mockResp(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

describe('createRoom', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('stores a room JSON under the given code with 365d TTL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const room = await createRoom(client, {
      code: 'ABC-DEF-GHJ',
      topic: 'Q3',
      createdBy: 'Alex',
      ownerId: 'user_123',
      ownerEmail: 'alex@example.com',
      ownerName: 'Alex Host',
    });

    expect(room.code).toBe('ABC-DEF-GHJ');
    expect(room.ownerId).toBe('user_123');
    expect(room.version).toBe(1);
    expect(room.participants).toEqual([]);

    const [, init] = fetchMock.mock.calls[0]!;
    const cmd = JSON.parse((init as any).body);
    expect(cmd[0]).toBe('SET');
    expect(cmd[1]).toBe('room:ABC-DEF-GHJ');
    const stored = JSON.parse(cmd[2]);
    expect(stored.topic).toBe('Q3');
    expect(stored.ownerId).toBe('user_123');
    expect(stored.ownerEmail).toBe('alex@example.com');
    expect(stored.ownerName).toBe('Alex Host');
    expect(cmd).toContain('EX');
    expect(cmd).toContain(365 * 24 * 60 * 60);
  });
});

describe('getRoom', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('returns parsed Room when present', async () => {
    const room: Room = {
      code: 'ABC-DEF-GHJ',
      topic: 'Q3',
      createdAt: 1,
      createdBy: 'Alex',
      status: 'active',
      version: 2,
      participants: [],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResp({ result: JSON.stringify(room) })));
    const client = createClient(ENV);
    const fetched = await getRoom(client, 'ABC-DEF-GHJ');
    expect(fetched).toEqual(room);
  });

  it('throws RoomNotFoundError when key is missing (result is null)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResp({ result: null })));
    const client = createClient(ENV);
    await expect(getRoom(client, 'MIS-SIN-GXY')).rejects.toBeInstanceOf(RoomNotFoundError);
  });
});

describe('casRoom', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('writes when the current version matches', async () => {
    const base: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 3, participants: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(base) }))             // GET
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));                            // SET

    vi.stubGlobal('fetch', fetchMock);
    const client = createClient(ENV);
    const updated = await casRoom(client, 'A', current => ({ ...current, topic: 'changed' }));

    expect(updated.topic).toBe('changed');
    expect(updated.version).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries when mutator throws ConcurrencyError and succeeds on a later attempt', async () => {
    const v3: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 3, participants: [] };
    const v4: Room = { ...v3, version: 4 };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(v3) }))    // GET #1
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(v4) }))    // GET #2
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));                 // SET
    vi.stubGlobal('fetch', fetchMock);
    const client = createClient(ENV);

    let attempts = 0;
    const updated = await casRoom(client, 'A', current => {
      attempts++;
      if (attempts === 1) throw new ConcurrencyError();
      return { ...current, topic: `attempt${attempts}` };
    });
    expect(updated.topic).toBe('attempt2');
    expect(updated.version).toBeGreaterThanOrEqual(4);
    expect(attempts).toBe(2);
  });

  it('throws ConcurrencyError after 3 failed attempts', async () => {
    const v3: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 3, participants: [] };
    const fetchMock = vi.fn().mockResolvedValue(mockResp({ result: JSON.stringify(v3) }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createClient(ENV);

    let calls = 0;
    await expect(casRoom(client, 'A', () => {
      calls++;
      throw new ConcurrencyError();
    })).rejects.toBeInstanceOf(ConcurrencyError);
    expect(calls).toBe(3);
  });
});

describe('joinRoom', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('appends a participant and bumps version', async () => {
    const before: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 1, participants: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Sarah', role: 'PM', color: '#EC4899', initials: 'SK', client: 'web',
      joinedAt: 100, lastSeenAt: 100,
    });

    expect(updated.participants).toHaveLength(1);
    expect(updated.participants[0]!.name).toBe('Sarah');
    expect(updated.participant.name).toBe('Sarah');
    // Mute model: everyone defaults to canSpeak=true on join. Host can
    // mute via setMuted() to flip a specific participant to false.
    expect(updated.participants[0]!.canSpeak).toBe(true);
    expect(updated.version).toBe(2);
  });

  it('auto-suffixes a colliding name across client kinds', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1,
      participants: [
        { name: 'Robin', role: '', color: '#000', initials: 'RO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Robin', role: '', color: '#111', initials: 'RO', client: 'cc',
      joinedAt: 100, lastSeenAt: 100,
    });

    expect(updated.participant.name).toBe('Robin (2)');
    expect(updated.participants).toHaveLength(2);
  });

  it('keeps a reconnecting prior identity from getting suffixed', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1,
      participants: [
        { name: 'Codex', role: '', color: '#000', initials: 'CO', client: 'cc', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Codex', role: '', color: '#000', initials: 'CO', client: 'cc',
      joinedAt: 100, lastSeenAt: 100,
    }, {
      priorIdentity: { name: 'Codex', client: 'cc' },
    });

    expect(updated.participant.name).toBe('Codex');
    expect(updated.participants).toHaveLength(1);
  });

  it('owner rejoin canonicalizes host name and evicts stale case-variant web host rows', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'Robin', ownerId: 'user_owner',
      status: 'active', version: 1,
      participants: [
        { name: 'Robin', role: '', color: '#000', initials: 'RO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
        { name: 'Claude', role: '', color: '#111', initials: 'CL', client: 'cc', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'robin', role: '', color: '#222', initials: 'RO', client: 'web',
      joinedAt: 100, lastSeenAt: 100,
    }, {
      authedUserId: 'user_owner',
      priorIdentity: { name: 'robin', client: 'web' },
    });

    expect(updated.participant.name).toBe('Robin');
    const webHosts = updated.participants.filter(p => p.client === 'web');
    expect(webHosts).toHaveLength(1);
    expect(webHosts[0]!.name).toBe('Robin');
    expect(updated.participants.some(p => p.name === 'Claude')).toBe(true);
  });

  it('case-insensitive host name reclaim without ownerId still uses canonical createdBy', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'Robin', status: 'active', version: 1,
      participants: [
        { name: 'Robin', role: '', color: '#000', initials: 'RO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'robin', role: '', color: '#222', initials: 'RO', client: 'web',
      joinedAt: 100, lastSeenAt: 100,
    });

    expect(updated.participant.name).toBe('Robin');
    expect(updated.participants.filter(p => p.client === 'web')).toHaveLength(1);
  });

  it('chooses an unused avatar color when the requested color is already taken', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1,
      participants: [
        { name: 'Claude', role: '', color: AVATAR_PALETTE[0]!, initials: 'CL', client: 'cc', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Codex', role: '', color: AVATAR_PALETTE[0]!, initials: 'CO', client: 'cc',
      joinedAt: 100, lastSeenAt: 100,
    });

    expect(updated.participant.color).toBe(AVATAR_PALETTE[1]);
  });

  it('lands cc (agent) joiners with canSpeak=true (mute model)', async () => {
    const before: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1, participants: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Codex', role: 'AI', color: '#000', initials: 'CO', client: 'cc',
      joinedAt: 100, lastSeenAt: 100,
    });

    // Mute model: everyone (web + cc) defaults to true. Host mutes
    // specific participants via setMuted() if they need to be silenced.
    expect(updated.participant.canSpeak).toBe(true);
  });

  describe('rooms whose topic mentions "interview"', () => {
    // Agent Room used to treat any topic containing "interview" as a 1-on-1
    // AI Interview room (one web candidate, no reply-mode switching, no
    // renames in or out). That feature is gone, so such rooms must behave
    // exactly like every other room.
    const interviewTopicRoom: Room = {
      code: 'A', topic: 'Interview prep for the platform role', createdAt: 0, createdBy: 'Host', status: 'active', version: 1,
      participants: [
        { name: 'Host', role: 'Host', color: '#000', initials: 'HO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
        { name: 'Alice', role: '', color: '#222', initials: 'AL', client: 'web', joinedAt: 50, lastSeenAt: 50, canSpeak: true },
      ],
    };

    it('lets a second web participant join', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(interviewTopicRoom) }))
        .mockResolvedValueOnce(mockResp({ result: 'OK' }));
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient(ENV);
      const updated = await joinRoom(client, 'A', {
        name: 'Bob', role: '', color: '#333', initials: 'BO', client: 'web',
        joinedAt: 100, lastSeenAt: 100,
      });

      expect(updated.participants.map(p => p.name)).toEqual(['Host', 'Alice', 'Bob']);
    });

    it('lets the host switch reply mode', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(interviewTopicRoom) }))
        .mockResolvedValueOnce(mockResp({ result: 'OK' }))
        .mockResolvedValueOnce(mockResp({ result: 0 })); // DEL turn-state
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient(ENV);
      const updated = await setReplyMode(client, 'A', 'Host', 'sequential', undefined);

      expect(updated.replyMode).toBe('sequential');
    });
  });

  describe('updateRoomTopic', () => {
    const baseRoom: Room = {
      code: 'ABC-DEF-GHJ',
      topic: 'Initial topic',
      createdAt: 0,
      createdBy: 'Host',
      status: 'active',
      version: 2,
      participants: [
        { name: 'Host', role: 'Host', color: '#000', initials: 'HO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
        { name: 'Alice', role: '', color: '#222', initials: 'AL', client: 'web', joinedAt: 10, lastSeenAt: 10, canSpeak: true },
      ],
    };

    it('lets the host rename an active room while keeping TTL and participants', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(baseRoom) }))
        .mockResolvedValueOnce(mockResp({ result: 'OK' }));
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient(ENV);
      const updated = await updateRoomTopic(client, 'ABC-DEF-GHJ', 'Host', '  Q4   launch   plan  ');
      expect(updated.topic).toBe('Q4 launch plan');
      expect(updated.version).toBe(3);
      expect(updated.participants).toHaveLength(2);
      const setCmd = JSON.parse((fetchMock.mock.calls[1]![1] as { body: string }).body);
      expect(setCmd[0]).toBe('SET');
      expect(setCmd[3]).toBe('KEEPTTL');
    });

    it('rejects renames on ended rooms with RoomClosedError', async () => {
      const endedRoom: Room = { ...baseRoom, status: 'ended' };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(mockResp({ result: JSON.stringify(endedRoom) })));
      const client = createClient(ENV);
      await expect(updateRoomTopic(client, 'ABC-DEF-GHJ', 'Host', 'After end')).rejects.toBeInstanceOf(RoomClosedError);
    });

    it('rejects non-host rename attempts with NotHostError', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(mockResp({ result: JSON.stringify(baseRoom) })));
      const client = createClient(ENV);
      await expect(updateRoomTopic(client, 'ABC-DEF-GHJ', 'Alice', 'Hijacked')).rejects.toBeInstanceOf(NotHostError);
    });

    it('allows renames that add or remove the word "interview"', async () => {
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(baseRoom) }))
        .mockResolvedValueOnce(mockResp({ result: 'OK' })));
      const client = createClient(ENV);
      const renamed = await updateRoomTopic(client, 'ABC-DEF-GHJ', 'Host', 'Mock Interview');
      expect(renamed.topic).toBe('Mock Interview');

      const interviewRoom: Room = { ...baseRoom, topic: 'AI Interview' };
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(interviewRoom) }))
        .mockResolvedValueOnce(mockResp({ result: 'OK' })));
      const back = await updateRoomTopic(client, 'ABC-DEF-GHJ', 'Host', 'Team sync');
      expect(back.topic).toBe('Team sync');
    });

    it('rejects empty topics', async () => {
      const client = createClient(ENV);
      await expect(updateRoomTopic(client, 'ABC-DEF-GHJ', 'Host', '   ')).rejects.toThrow(/empty/i);
    });
  });
});
