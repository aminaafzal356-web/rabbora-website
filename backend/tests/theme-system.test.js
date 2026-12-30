const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const publicPages = fs
  .readdirSync(root)
  .filter((f) => f.endsWith(".html"))
  .sort();

test("every public page loads theme.css and theme.js", () => {
  assert.ok(publicPages.length >= 30, "expected the public page set");
  for (const page of publicPages) {
    const html = read(page);
    assert.ok(html.includes('href="theme.css?v=theme-1"'), `${page} must load theme.css`);
    assert.ok(html.includes('src="theme.js?v=theme-1"'), `${page} must load theme.js`);
  }
});

test("pre-paint script defaults to emerald-gold and accepts only known themes", () => {
  const html = read("index.html");
  const pre = html.match(/<script>\(function\(\)\{var d=document\.documentElement[\s\S]*?<\/script>/);
  assert.ok(pre, "pre-paint script must be in the head of index.html");
  assert.ok(pre[0].includes('v="emerald-gold"'), "default must be emerald-gold");
  assert.ok(pre[0].includes('"ivory-champagne"') && pre[0].includes('"silver-platinum"'));
  assert.ok(pre[0].includes('localStorage.getItem("rabbora-theme")'), "must read the rabbora-theme key");
  assert.ok(pre[0].includes("try{"), "storage read must be guarded");
});

test("theme.css defines Emerald defaults and both alternative themes", () => {
  const css = read("theme.css");
  assert.ok(/:root\s*\{[^}]*--color-forest:\s*#1b3a2f;/.test(css), "emerald defaults on :root");
  assert.ok(css.includes('html[data-theme="ivory-champagne"]'), "champagne theme block");
  assert.ok(css.includes('html[data-theme="silver-platinum"]'), "silver theme block");
});

test("theme.js persists safely and uses a radiogroup", () => {
  const js = read("theme.js");
  assert.ok(js.includes('"rabbora-theme"'), "uses the rabbora-theme storage key");
  assert.ok(js.includes("try {") && js.includes("catch (e)"), "storage access is guarded");
  assert.ok(js.includes('role\', \'radiogroup\'') || js.includes("'radiogroup'") || js.includes('"radiogroup"'), "radiogroup pattern");
  assert.ok(js.includes("ArrowRight") && js.includes("Home") && js.includes("End"), "keyboard support");
});

test("admin pages do not load the public theme", () => {
  const adminDir = path.join(root, "admin");
  if (!fs.existsSync(adminDir)) return;
  for (const f of fs.readdirSync(adminDir).filter((x) => x.endsWith(".html"))) {
    assert.equal(read(path.join("admin", f)).includes("theme.css?v=theme-1"), false, `admin/${f} must not load theme.css`);
  }
});