import nextConfig from '../../next.config';

/** PO-05: the Dictionary area is never cached and may only connect to its own origin. */
describe('Dictionary route headers (next.config)', () => {
  it('sets no-store and connect-src self on /student/english and below', async () => {
    const rules = await nextConfig.headers!();
    const rule = rules.find((r) => r.source === '/student/english/:path*');
    expect(rule).toBeDefined();
    const h = Object.fromEntries(rule!.headers.map((x) => [x.key.toLowerCase(), x.value]));
    expect(h['cache-control']).toBe('no-store');
    expect(h['content-security-policy']).toBe("connect-src 'self'");
  });
});
