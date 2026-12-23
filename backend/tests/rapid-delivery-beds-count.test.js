"use strict";
// Static checks for rapid-delivery-beds.html / .js: the bed count shown to customers
// must match the product cards, and the "Bed Not Found" view must start hidden.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const html = fs.readFileSync(path.join(root, "rapid-delivery-beds.html"), "utf8");
const js = fs.readFileSync(path.join(root, "rapid-delivery-beds.js"), "utf8");

const cardSlugs = [...html.matchAll(/<article class="product-card rd2-product-card"[^>]*data-slug="([^"]+)"/g)].map((m) => m[1]);
const dataSlugs = [...js.matchAll(/"slug": "(rapid-\d+)"/g)].map((m) => m[1]);

test("product cards are unique and match the product data", () => {
  assert.equal(new Set(cardSlugs).size, cardSlugs.length, "duplicate card slugs");
  assert.deepEqual([...cardSlugs].sort(), [...dataSlugs].sort());
});

test("initial toolbar count matches the number of product cards", () => {
  const m = html.match(/id="rd2ProductCount">(\d+) Beds</);
  assert.ok(m, "toolbar count element missing");
  assert.equal(Number(m[1]), cardSlugs.length);
});

test("hero copy count matches the number of product cards", () => {
  const m = html.match(/id="rd2HeroCount">(\d+)</);
  assert.ok(m, "hero count element missing");
  assert.equal(Number(m[1]), cardSlugs.length);
});

test("script keeps the hero count in sync with the rendered cards", () => {
  assert.match(js, /getElementById\("rd2HeroCount"\)/);
  assert.match(js, /heroCountEl\.textContent = String\(cards\.length\)/);
});

test("Bed Not Found view starts hidden", () => {
  assert.match(html, /<div id="rd2NotFoundView" hidden>/);
});