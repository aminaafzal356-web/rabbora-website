// Rabbora Living — admin Delivery services page styling (admin/css/delivery-services.css).
//
// Static checks: the stylesheet is loaded by the page, every id and class the page
// script depends on still exists in the HTML, the stylesheet only uses admin tokens
// that admin.css defines, and rules that touch shared classes are scoped to this
// page's panels so other admin pages keep their look. Layout, overflow and clicks
// were checked in a real browser at 1280, 820 and 390 px wide.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const html = fs.readFileSync(path.join(ROOT, "admin", "delivery-services.html"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "admin", "css", "delivery-services.css"), "utf8");
const adminCss = fs.readFileSync(path.join(ROOT, "admin", "css", "admin.css"), "utf8");
const js = fs.readFileSync(path.join(ROOT, "admin", "js", "delivery-services.js"), "utf8");

test("the page loads this stylesheet from admin/css", () => {
  assert.match(html, /<link[^>]+href="css\/delivery-services\.css(\?v=\d+)?"/);
});

test("every element id the page script uses still exists in the HTML", () => {
  const ids = [...js.matchAll(/getElementById\("([^"]+)"\)|\$\("#([^"]+)"\)/g)].map((m) => m[1] || m[2]);
  assert.ok(ids.length > 5, "the script looks up several ids");
  for (const id of new Set(ids)) {
    assert.ok(html.includes(`id="${id}"`), `missing id ${id}`);
  }
});

test("the three panels and tabs keep their ids", () => {
  for (const id of ["dsTab-services", "dsTab-feedback", "dsTab-sms", "dsPanel-services", "dsPanel-feedback", "dsPanel-sms"]) {
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  }
});

test("only admin tokens defined in admin.css are used", () => {
  const used = new Set([...css.matchAll(/var\((--a-[a-z-]+)\)/g)].map((m) => m[1]));
  assert.ok(used.size > 5, "the stylesheet uses the shared admin tokens");
  for (const token of used) {
    assert.ok(adminCss.includes(`${token}:`), `${token} is defined in admin.css`);
  }
});

test("local tokens are defined before use", () => {
  const used = new Set([...css.matchAll(/var\((--ds-[a-z-]+)\)/g)].map((m) => m[1]));
  for (const token of used) {
    assert.ok(css.includes(`${token}:`), `${token} is defined in this stylesheet`);
  }
});

test("rules for shared st-/dr-/admin-btn classes are scoped to this page", () => {
  const scoped = /(#dsPanel-services|#dsPanel-feedback|#dsPanel-sms|:has\(#dsPanel-services\))/;
  const shared = /(^|[\s,{])\.(st-[a-z-]+|dr-[a-z-]+|admin-btn[a-z-]*|admin-section-title|admin-panel)\b/;
  for (const block of css.split("}")) {
    const selector = block.split("{")[0];
    if (!selector.trim() || selector.trim().startsWith("/*") || selector.includes("@media") || selector.includes(":root")) continue;
    if (shared.test(selector)) {
      assert.ok(scoped.test(selector), `shared class rule not scoped: ${selector.trim().slice(0, 90)}`);
    }
  }
});

test("the page has responsive breakpoints and no fixed widths that force overflow", () => {
  assert.match(css, /@media \(max-width: 1023px\)/);
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /#dsPanel-services/);
  assert.match(css, /:has\(#dsPanel-services\)/);
  assert.ok(!/(?<![-\w])width:\s*\d{4,}px/.test(css), "no fixed width above 999px");
});

test("form controls share one minimum height", () => {
  assert.match(css, /min-height: 44px/);
});