const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Checks the page that `npm run build` made, so run the build first.
const html = fs.readFileSync(path.join(__dirname, "..", ".next", "server", "pages", "index.html"), "utf8");

test("landing page: every Log in link stays on this site", () => {
  const links = [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gs)].filter(([, , text]) => /log ?in|sign ?in/i.test(text.replace(/<[^>]+>/g, "")));
  assert.equal(links.length, 3);
  for (const [, href] of links) assert.equal(href, "/login");
});

test("landing page: official address is the dashboard's own, never the router address", () => {
  const url = "https://tr069-api.thediv.in/";
  assert.equal(html.match(/<link[^>]*rel="canonical"[^>]*href="([^"]*)"/)?.[1], url);
  assert.equal(html.match(/<meta[^>]*property="og:url"[^>]*content="([^"]*)"/)?.[1], url);
  const ld = JSON.parse(html.match(/<script[^>]*application\/ld\+json[^>]*>(.*?)<\/script>/s)[1]);
  assert.equal(ld["@graph"].find(n => n["@type"] === "SoftwareApplication").url, url);
  assert.ok(!html.includes("//acs.thediv.in"));
});

test("every page is sent with security headers, and no other site can frame it", () => {
  const { headers } = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".next", "routes-manifest.json"), "utf8"));
  const rule = headers.find(h => h.source === "/:path*");
  const sent = Object.fromEntries(rule.headers.map(h => [h.key, h.value]));
  const csp = Object.fromEntries(sent["Content-Security-Policy"].split("; ").map(d => [d.split(" ")[0], d.split(" ").slice(1).join(" ")]));
  assert.equal(csp["frame-ancestors"], "'none'");
  assert.equal(csp["script-src"], "'self'");
  for (const k of ["Strict-Transport-Security", "X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy", "Permissions-Policy"]) assert.ok(sent[k], k);
});

test("landing page: promises only what the product does", () => {
  const text = html.replace(/<script\b.*?<\/script>/gs, "").replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(text, /never in plain text|every change|every action|PPPoE, VLAN|PPPoE and VLAN|without risking/i);
});
