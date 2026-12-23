// Scoped to the AetherHost dashboard, not tenant applications. Do not add
// includeSubDomains without first verifying HTTPS for every customer subdomain.
// This initial CSP deliberately does not restrict script or network sources:
// Clerk, the FlowMeet widget and application previews need a separate audit
// before a nonce-based script policy can be enforced safely.
export const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
  { key: 'Content-Security-Policy', value: "object-src 'none'; base-uri 'self'; frame-ancestors 'self'" },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
];
