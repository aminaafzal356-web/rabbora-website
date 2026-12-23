"use strict";
// Static checks for faqs.js and the delivery postcode checker in delivery.js.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..", "..");
const faqs = fs.readFileSync(path.join(root, "faqs.js"), "utf8");
const delivery = fs.readFileSync(path.join(root, "delivery.js"), "utf8");
const deliveryHtml = fs.readFileSync(path.join(root, "delivery.html"), "utf8");
const faqsHtml = fs.readFileSync(path.join(root, "faqs.html"), "utf8");

const categoryIds = [...faqs.matchAll(/\{ id: "([a-z]+)", label:/g)].map((m) => m[1]);
const items = [...faqs.matchAll(/id: "([a-z-]+)",\s*category: "([a-z]+)",\s*question: "([^"]+)"/g)]
  .map((m) => ({ id: m[1], category: m[2], question: m[3] }));

test("FAQ items have unique ids and known categories", () => {
  const ids = items.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate FAQ id");
  for (const item of items) assert.ok(categoryIds.includes(item.category), `unknown category for ${item.id}`);
});

test("FAQ covers tracking and warranty categories", () => {
  assert.ok(categoryIds.includes("tracking"));
  assert.ok(categoryIds.includes("warranty"));
  for (const cat of ["tracking", "warranty"]) {
    assert.ok(items.filter((i) => i.category === cat).length >= 3, `too few ${cat} questions`);
  }
});

test("no duplicate questions", () => {
  const qs = items.map((i) => i.question.toLowerCase());
  assert.equal(new Set(qs).size, qs.length);
});

test("FAQ data contains no internal drafting notes", () => {
  const block = faqs.slice(faqs.indexOf("var FAQ_ITEMS"), faqs.indexOf("var LINK_REPLACEMENTS"));
  assert.ok(block.length > 1000, "FAQ_ITEMS block not found");
  for (const phrase of ["TBC", "TODO", "to be confirmed", "Client to", "[Client", "placeholder"]) {
    assert.equal(block.includes(phrase), false, `FAQ contains: ${phrase}`);
  }
});

test("FAQ does not promise exchanges or live GPS tracking", () => {
  assert.equal(/exchange[^.]*(may be possible|available)/i.test(faqs), false);
  assert.equal(/(?<!not )live gps/i.test(faqs), false);
});

test("faqs.html loads a versioned stylesheet and script", () => {
  assert.match(faqsHtml, /href="faqs\.css\?v=/);
  assert.match(faqsHtml, /src="faqs\.js\?v=/);
});

// Pull the postcode pattern and the result function out of delivery.js and run them.
function loadPostcodeLogic() {
  const start = delivery.indexOf("var UK_POSTCODE_PATTERN");
  const end = delivery.indexOf("function initPostcodeCheck");
  assert.ok(start > 0 && end > start, "postcode logic not found");
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(delivery.slice(start, end) + "\nthis.postcodeCheckResult = postcodeCheckResult; this.isValidUkPostcodeFormat = isValidUkPostcodeFormat;", sandbox);
  return sandbox;
}

test("postcode validation accepts valid UK formats and rejects invalid ones", () => {
  const { isValidUkPostcodeFormat } = loadPostcodeLogic();
  for (const ok of ["SW1A 1AA", "sw1a1aa", "M1 1AE", "B33 8TH", "CR2 6XH", "DN55 1PT", "W1A 0AX", "  EC1A 1BB  "]) {
    assert.equal(isValidUkPostcodeFormat(ok), true, `should accept ${ok}`);
  }
  for (const bad of ["", "12345", "SW1A", "SW1A 1A", "ABCDE 123", "SW1A 1AAA", "!!! ###", "SW1A-1AA", "1AA SW1"]) {
    assert.equal(isValidUkPostcodeFormat(bad), false, `should reject ${bad}`);
  }
});

test("postcode checker never claims delivery is available", () => {
  const { postcodeCheckResult } = loadPostcodeLogic();
  for (const input of ["SW1A 1AA", "M1 1AE", "BT1 1AA", "", "nonsense"]) {
    const r = postcodeCheckResult(input);
    assert.notEqual(r.status, "available");
    assert.doesNotMatch(r.message, /delivery (is )?available|we deliver to|will be delivered/i);
  }
  assert.equal(postcodeCheckResult("nonsense").status, "invalid");
  assert.equal(postcodeCheckResult("SW1A 1AA").status, "contact");
});

test("delivery page has the postcode form and the fallback contact link", () => {
  assert.match(deliveryHtml, /id="deliveryPostcodeForm"/);
  assert.match(deliveryHtml, /id="deliveryPostcodeInput"/);
  assert.match(deliveryHtml, /id="deliveryPostcodeResult"/);
  assert.match(deliveryHtml, /href="contact\.html"/);
  assert.equal(delivery.includes("checkDeliveryCoverage"), false, "old always-rejecting stub still present");
});

test("Good to know paragraph is shorter and keeps the contact fallback", () => {
  assert.ok(deliveryHtml.includes("Tracking updates depend on the courier information we receive, so they are not live GPS."), "shortened tracking paragraph missing");
  assert.ok(deliveryHtml.includes('href="contact.html">contact our customer support team'));
  assert.equal(deliveryHtml.includes("Tracking details are added as your order moves through processing and dispatch"), false);
});