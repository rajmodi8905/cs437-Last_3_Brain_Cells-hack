// The security headers of every response. The server sends them itself, so they are there behind
// any proxy (docs/pilot/campus-hosting.md). The values match pilot/deploy/Caddyfile, which
// explains each one; pilot/tests/security-headers.test.ts keeps the two the same.
import type { RequestListener } from 'node:http';

const HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self' https:; img-src 'self' blob: data:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

/** Sets defaults before the handler runs; a response that sets its own value keeps it. */
export function withSecurityHeaders(origin: string, handler: RequestListener): RequestListener {
  const headers = Object.entries({
    ...HEADERS,
    ...(origin.startsWith('https://')
      ? { 'strict-transport-security': 'max-age=31536000' }
      : {
          // On a developer's own computer the models may come from a local copy, as in the tests.
          'content-security-policy': HEADERS['content-security-policy'].replace(
            "connect-src 'self'",
            "connect-src 'self' http://127.0.0.1:*",
          ),
        }),
  });
  return (req, res) => {
    for (const [name, value] of headers) res.setHeader(name, value);
    return handler(req, res);
  };
}
