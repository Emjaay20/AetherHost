# Dashboard response headers

The AetherHost dashboard sets browser security headers in its Next.js configuration. These settings do not configure independently hosted tenant applications.

- HSTS applies to the responding host for one year. `includeSubDomains` and preload are deliberately omitted until all current and future subdomains have been audited for HTTPS.
- `X-Content-Type-Options: nosniff` prevents browsers from guessing another content type.
- `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` prevent third-party sites from framing the dashboard, while preserving same-origin previews.
- `Referrer-Policy: strict-origin-when-cross-origin` limits information sent in cross-origin referrers.
- Next.js no longer advertises itself in `X-Powered-By`.
- The initial CSP also disables plugin objects and limits base URLs. It is **not a complete XSS protection policy**: it does not restrict scripts or network connections. A stricter nonce-based policy requires testing Clerk sign-in, the FlowMeet widget, application previews, and other external services before enforcement. Output encoding and sanitization remain necessary.

After deployment, check actual HTTPS responses for the homepage, sign-in, console, static assets and error pages, including CDN/proxy generated errors. Verify authentication, FlowMeet and previews in a real browser. Next.js response headers do not guarantee headers on responses generated upstream or by middleware failures.
