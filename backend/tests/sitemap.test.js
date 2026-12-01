// Rabbora Living — sitemap.xml and robots.txt tests.
// No database needed. Starts a small HTTP server with the real website file
// server and the sitemap routes, then checks every listed address.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const path = require("path");
const fs = require("fs");

const ROOT = path.join(__dirname, "..", "..");
const sitemap = require("../services/sitemapService");
const { createSiteMiddleware } = require("../middleware/staticSite");
const { createSeoRouter } = require("../routes/seo");

const ALL_CONFIGURED = [
  sitemap.HOMEPAGE,
  ...sitemap.CATEGORY_PAGES,
  ...sitemap.OTHER_PUBLIC_PAGES,
];

// Returns the list of <loc> values, after checking the XML is well formed.
function parseSitemap(xml) {
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n/);
  assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  assert.match(xml, /<\/urlset>\n$/);

  // Every opening tag must be closed in the right order.
  const stack = [];
  const tagPattern = /<(\/?)([A-Za-z][\w:-]*)[^>]*?(\/?)>/g;
  let m;
  while ((m = tagPattern.exec(xml)) !== null) {
    const [, closing, name, selfClosing] = m;
    if (selfClosing) continue;
    if (closing) {
      assert.equal(stack.pop(), name, `mismatched closing tag </${name}>`);
    } else {
      stack.push(name);
    }
  }
  assert.equal(stack.length, 0, "unclosed tags in sitemap");

  const locs = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((x) => x[1]);
  const urlBlocks = (xml.match(/<url>/g) || []).length;
  assert.equal(urlBlocks, locs.length, "every <url> needs exactly one <loc>");
  return locs;
}

test("the listed pages are exactly the configured public pages that exist and are indexable", () => {
  const pages = sitemap.listPublicPages(ROOT);
  assert.deepEqual(
    pages.map((p) => p.file),
    ALL_CONFIGURED,
    "a configured page is missing from the website folder or is marked noindex"
  );
});

test("every configured page file exists in the website folder", () => {
  for (const file of ALL_CONFIGURED) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `missing page file ${file}`);
  }
});

test("no admin, login, cart, checkout, account, API or private page is listed", () => {
  const xml = sitemap.sitemapFor(ROOT);
  for (const file of sitemap.NEVER_LISTED) {
    assert.ok(!xml.includes(`/${file}`), `${file} must not be in the sitemap`);
  }
  for (const bad of ["/admin", "/api", "/backend", "/tests", "/database", "/node_modules"]) {
    assert.ok(!xml.includes(bad), `${bad} must not be in the sitemap`);
  }
  // The newsletter page is noindex, so it must not be listed either.
  assert.equal(sitemap.isIndexable(ROOT, "newsletter.html"), false);
});

test("every address is canonical HTTPS on rabbora.co.uk, with no fragment, query or duplicate", () => {
  const locs = parseSitemap(sitemap.sitemapFor(ROOT));
  assert.ok(locs.length > 0);
  for (const loc of locs) {
    assert.ok(loc.startsWith("https://rabbora.co.uk/"), `not canonical HTTPS: ${loc}`);
    assert.ok(!loc.includes("#"), `fragment in address: ${loc}`);
    assert.ok(!loc.includes("?"), `query in address: ${loc}`);
    assert.ok(!loc.startsWith("https://rabbora.co.uk/%"), `encoded path: ${loc}`);
  }
  assert.equal(new Set(locs).size, locs.length, "duplicate address in sitemap");
  assert.equal(locs[0], "https://rabbora.co.uk/", "the homepage comes first");
});

test("the sitemap XML is well formed and escapes special characters", () => {
  const xml = sitemap.buildSitemapXml([{ url: "https://rabbora.co.uk/a&b<c>.html" }]);
  const locs = parseSitemap(xml);
  assert.deepEqual(locs, ["https://rabbora.co.uk/a&amp;b&lt;c&gt;.html"]);
  const empty = parseSitemap(sitemap.buildSitemapXml([]));
  assert.deepEqual(empty, []);
});

test("robots.txt blocks private areas and names the sitemap address", () => {
  const txt = sitemap.ROBOTS_TXT;
  assert.match(txt, /^User-agent: \*$/m);
  for (const rule of ["Disallow: /admin/", "Disallow: /api/", "Disallow: /cart.html", "Disallow: /checkout.html", "Disallow: /account.html"]) {
    assert.ok(txt.includes(rule), `missing rule: ${rule}`);
  }
  assert.match(txt, /^Sitemap: https:\/\/rabbora\.co\.uk\/sitemap\.xml$/m);
});

// ---------------------------------------------------------------
// Real HTTP checks: every address in the sitemap must return a page.
// ---------------------------------------------------------------

let server;
let base;

before(async () => {
  const app = express();
  app.use(...createSiteMiddleware(ROOT));
  app.use(createSeoRouter(ROOT));
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test("GET /sitemap.xml returns XML with the right content type", async () => {
  const res = await fetch(`${base}/sitemap.xml`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^application\/xml/);
  parseSitemap(await res.text());
});

test("GET /robots.txt returns plain text with the sitemap line", async () => {
  const res = await fetch(`${base}/robots.txt`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/plain/);
  assert.match(await res.text(), /^Sitemap: https:\/\/rabbora\.co\.uk\/sitemap\.xml$/m);
});

test("every sitemap address serves a page (HTTP 200) through the real website server", async () => {
  const locs = parseSitemap(await (await fetch(`${base}/sitemap.xml`)).text());
  for (const loc of locs) {
    const pathOnly = new URL(loc).pathname; // canonical origin replaced by the local server
    const res = await fetch(`${base}${pathOnly}`);
    assert.equal(res.status, 200, `${loc} did not return 200`);
    assert.match(res.headers.get("content-type") || "", /^text\/html/, `${loc} is not an HTML page`);
  }
});