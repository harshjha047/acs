const api = process.env.NEXT_PUBLIC_API_URL || "/api";
const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  `connect-src 'self'${/^https?:/.test(api) ? ` ${new URL(api).origin}` : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

const securityHeaders = Object.entries({
  "Content-Security-Policy": csp,
  "Strict-Transport-Security": "max-age=31536000",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()"
}).map(([key, value]) => ({ key, value }));

const nextConfig = {
  output: "standalone",
  poweredByHeader: false,
  // `next dev` needs eval and a websocket, which the policy blocks.
  headers: async () => (process.env.NODE_ENV === "development" ? [] : [{ source: "/:path*", headers: securityHeaders }])
};
export default nextConfig;
