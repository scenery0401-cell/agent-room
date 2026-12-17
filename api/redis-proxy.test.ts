import { describe, expect, it } from 'vitest';
import { CAS_SCRIPT, DOC_CAS_SCRIPT } from '@agent-room/upstash-client';
import { ProxyPolicyError, assertAllowedCommand, assertAllowedPipeline } from './_redisProxyPolicy.js';

const ok = (c: unknown) => expect(() => assertAllowedCommand(c)).not.toThrow();
const bad = (c: unknown) => expect(() => assertAllowedCommand(c)).toThrow(ProxyPolicyError);

describe('redis proxy policy', () => {
  it('allows the commands and key prefixes the web client uses', () => {
    ok(['GET', 'room:ABC-DEF-GHJ']);
    ok(['SET', 'room:ABC-DEF-GHJ', '{}', 'EX', 3600]);
    ok(['LRANGE', 'room-msgs:ABC-DEF-GHJ', 0, -1]);
    ok(['DEL', 'turn-state:ABC-DEF-GHJ', 'task-board:ABC-DEF-GHJ']);
    ok(['EVAL', CAS_SCRIPT, '1', 'task-board:ABC-DEF-GHJ', 'absent', '', '{}', 60]);
    ok(['EVAL', DOC_CAS_SCRIPT, 6, 'room:A', 'room-doc:A:x', 'room-doc-revs:A:x', 'room-docs-meta:A', 'room-docs-index:A', 'room-docs-active:A']);
  });

  it('rejects dangerous commands, foreign keys and unknown scripts', () => {
    bad(['FLUSHALL']);
    bad(['KEYS', '*']);
    bad(['CONFIG', 'GET', '*']);
    bad(['GET', 'room-webhooks:ABC-DEF-GHJ']);
    bad(['SADD', 'pro:waitlist', 'a@b.c']);
    bad(['GET', 'room:']);
    bad(['DEL', 'room:A', 'other:key']);
    bad(['EVAL', "return redis.call('FLUSHALL')", '0']);
    bad(['EVAL', CAS_SCRIPT, '1', 'room-webhooks:A']);
    bad([]);
    bad('GET room:A');
  });

  it('checks every command in a pipeline and caps its length', () => {
    expect(() => assertAllowedPipeline([['GET', 'room:A'], ['LLEN', 'room-msgs:A']])).not.toThrow();
    expect(() => assertAllowedPipeline([['GET', 'room:A'], ['FLUSHDB']])).toThrow(ProxyPolicyError);
    expect(() => assertAllowedPipeline([])).toThrow(ProxyPolicyError);
    expect(() => assertAllowedPipeline(Array.from({ length: 65 }, () => ['GET', 'room:A']))).toThrow(ProxyPolicyError);
  });
});
