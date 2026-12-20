// Rabbora Living — admin "Services, ratings and SMS" page (admin/delivery-services.html).
//
// Regression test for "Cannot GET /admin/delivery-services.html". The page is a
// static file under admin/, served by middleware/staticSite.js. These checks make
// sure the file exists and is complete, every file it loads exists, the admin
// sidebar links to real pages, and the static server returns the page.
//
// The file must also be committed to git. A missing commit only shows up on the
// live site, so it is checked by the deployment step, not by this test.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { createSiteMiddleware } = require("../middleware/staticSite");

const ROOT = path.join(__dirname, "..", "..");
const ADMIN = path.join(ROOT, "admin");
const PAGE = path.join(ADMIN, "delivery-services.html");

function localReferences(html) {
  const refs = new Set();
  const re = /(?:href|src)="([^"#?]+)(?:\?[^"]*)?"/g;
  let m;
  while ((m = re.exec(html))) {
    if (!/^(https?:|\/\/|mailto:|data:)/i.test(m[1])) refs.add(m[1]);
  }
  return [...refs];
}

test("the admin Services, ratings and SMS page file exists and is complete", () => {
  assert.ok(fs.existsSync(PAGE), "admin/delivery-services.html exists");
  const html = fs.readFileSync(PAGE, "utf8");
  assert.match(html, /<!doctype html>/i, "starts with a doctype");
  assert.match(html.trimEnd(), /<\/html>$/i, "ends with </html> (not cut off)");
  assert.match(html, /<title>[^<]+<\/title>/i, "has a title");
});

test("every stylesheet, script and image the page loads exists in the project", () => {
  const html = fs.readFileSync(PAGE, "utf8");
  const refs = localReferences(html);
  assert.ok(refs.length >= 4, "the page references its stylesheets and scripts");
  for (const ref of refs) {
    const file = path.resolve(ADMIN, ref);
    assert.ok(fs.existsSync(file), `${ref} exists (looked for ${path.relative(ROOT, file)})`);
  }
});

test("every admin sidebar link points to a page that exists", () => {
  const auth = fs.readFileSync(path.join(ADMIN, "js", "admin-auth.js"), "utf8");
  const hrefs = [...auth.matchAll(/href:\s*"([^"]+\.html)"/g)].map((m) => m[1]);
  assert.ok(hrefs.includes("delivery-services.html"), "the sidebar links to the Services page");
  for (const href of hrefs) {
    assert.ok(fs.existsSync(path.join(ADMIN, href)), `sidebar link ${href} has a page`);
  }
});

test("the static server returns the page at /admin/delivery-services.html", async () => {
  const app = express();
  app.use(...createSiteMiddleware(ROOT));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/admin/delivery-services.html`);
    assert.equal(res.status, 200, "the page is found, not 'Cannot GET'");
    assert.match(res.headers.get("content-type") || "", /text\/html/);
    const body = await res.text();
    assert.match(body, /<\/html>/i, "the whole page is sent");

    const css = await fetch(`http://127.0.0.1:${port}/admin/css/delivery-services.css`);
    assert.equal(css.status, 200, "its stylesheet is served");
    const js = await fetch(`http://127.0.0.1:${port}/admin/js/delivery-services.js`);
    assert.equal(js.status, 200, "its script is served");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a missing admin page is still a 404, not a served file", async () => {
  const app = express();
  app.use(...createSiteMiddleware(ROOT));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/admin/does-not-exist-page.html`);
    assert.equal(res.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});