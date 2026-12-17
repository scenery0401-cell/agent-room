// The web app no longer holds Upstash credentials. Every Redis command goes
// to this deployment's own `/api/redis` proxy (api/redis-proxy.ts), which
// adds the server-side token and only forwards an allowlisted set of
// commands. Do not add VITE_UPSTASH_* variables: anything VITE_-prefixed is
// baked into the public JS bundle.
const origin = typeof window !== 'undefined' ? window.location.origin : '';

export const ENV = {
  upstash: {
    url: `${origin}/api/redis`,
    // Placeholder only; the proxy ignores it and uses its own server token.
    token: 'server-proxy',
  },
};
