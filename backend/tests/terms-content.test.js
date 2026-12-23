const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const terms = fs.readFileSync(path.join(root, "terms-and-conditions.html"), "utf8");
const article = terms.slice(terms.indexOf('<article class="lg-article"'), terms.indexOf("</article>"));

test("Terms page has no placeholders or TODO notes", () => {
  assert.equal(/lg-placeholder/.test(terms), false);
  assert.equal(/TODO/.test(terms), false);
  assert.equal(/\[DATE\]/.test(terms), false);
  assert.equal(/\[Clause /.test(terms), false);
});

test("Terms page has a last-updated date", () => {
  assert.match(terms, /<p class="lg-updated">Last updated: 22 December 2026<\/p>/);
});

test("every clause section has body text", () => {
  const sections = terms.split('<section class="lg-clause"').slice(1);
  assert.equal(sections.length, 18);
  for (const s of sections) {
    const body = s.split("</section>")[0];
    assert.match(body, /<p>/, "section without paragraph: " + body.slice(0, 80));
  }
});

test("internal links on Terms resolve to existing pages", () => {
  const hrefs = [...article.matchAll(/href="([^"#:]+\.html)"/g)].map((m) => m[1]);
  assert.ok(hrefs.length > 0);
  for (const href of new Set(hrefs)) {
    assert.ok(fs.existsSync(path.join(root, href)), "missing page: " + href);
  }
});

test("Terms do not copy another business's identity", () => {
  assert.equal(/pascal/i.test(terms), false);
});

test("Terms do not make an exchange or finance promise", () => {
  assert.equal(/we will exchange/i.test(article), false);
  assert.equal(/interest[- ]free/i.test(article), false);
});