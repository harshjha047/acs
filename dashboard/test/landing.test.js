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
