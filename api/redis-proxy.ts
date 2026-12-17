// Vercel Function: browser → Upstash REST proxy.
//
// The web app's UpstashClient points at `${origin}/api/redis` (see
// apps/web/src/env.ts). vercel.json rewrites `/api/redis` and
// `/api/redis/pipeline` here, so the request shapes match Upstash's REST API
// exactly and `@agent-room/upstash-client` needs no changes. The real token
// stays in UPSTASH_REDIS_REST_TOKEN (server env, never VITE_-prefixed); any
// Authorization header the browser sends is ignored.

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@agent-room/upstash-client';
import { ProxyPolicyError, assertAllowedCommand, assertAllowedPipeline } from './_redisProxyPolicy.js';
import { appendedMessages, bridgeWithin, readBridgeConfig } from './_orbitBridge.js';

// Upper bound on how long a chat write waits for the Orbit mention bridge
// (only messages that @-mention a configured target ever do any work).
const BRIDGE_BUDGET_MS = 4_500;

function readServerEnv(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

function parseBody(req: VercelRequest): unknown {
  const b = req.body as unknown;
  if (typeof b === 'string') return JSON.parse(b);
  if (b instanceof Uint8Array) return JSON.parse(Buffer.from(b).toString('utf8'));
  return b;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }
  const env = readServerEnv();
  if (!env) {
    res.status(503).json({ error: 'Room storage is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN on the deployment.' });
    return;
  }

  const pipeline = String(req.query.op ?? '') === 'pipeline';
  let body: unknown;
  try {
    body = parseBody(req);
    if (pipeline) assertAllowedPipeline(body);
    else assertAllowedCommand(body);
  } catch (e) {
    const msg = e instanceof ProxyPolicyError ? e.message : 'invalid JSON body';
    res.status(400).json({ error: msg });
    return;
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${env.url}${pipeline ? '/pipeline' : '/'}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
  } catch {
    res.status(502).json({ error: 'upstream_unreachable' });
    return;
  }
  const text = await upstream.text();

  // Orbit mention bridge: a chat message a person sent from the web room may
  // @-mention a watched agent. Off (and free) unless its server env is set.
  if (upstream.ok) {
    const config = readBridgeConfig();
    if (config) {
      try {
        const cmds = (pipeline ? body : [body]) as (string | number)[][];
        const items = appendedMessages(cmds, JSON.parse(text));
        if (items.length > 0) {
          await bridgeWithin(BRIDGE_BUDGET_MS, createClient(env), items, { config });
        }
      } catch { /* the chat write already succeeded */ }
    }
  }

  res.status(upstream.status);
  res.setHeader('Content-Type', 'application/json');
  res.send(text);
}
