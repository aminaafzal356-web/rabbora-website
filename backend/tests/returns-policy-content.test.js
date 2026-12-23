"use strict";
// Static checks for returns.html: internal drafting notes must not reach customers,
// the required policy sections must exist, and contact details must match the site.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const html = fs.readFileSync(path.join(root, "returns.html"), "utf8");
const footer = fs.readFileSync(path.join(root, "footer.js"), "utf8");
const contact = fs.readFileSync(path.join(root, "contact.html"), "utf8");

test("no internal drafting notes or placeholders remain", () => {
  const banned = [
    "lg-placeholder", "[Client", "Client to", "to be confirmed", "to be added",
    "being finalised", "No fixed collection charge has been assumed", "No time limit has been assumed",
    "No return address", "No cancellation fee has been assumed", "still to be completed",
    "Items marked for confirmation", "Clause 10.", "TODO", "TBC",
  ];
  for (const phrase of banned) {
    assert.equal(html.includes(phrase), false, `internal phrase still present: ${phrase}`);
  }
});

test("required policy sections exist and are in the contents list", () => {
  const ids = ["introduction", "consumer-rights", "change-of-mind", "bespoke-made-to-order", "before-manufacture",
    "after-manufacture", "faulty-goods", "return-procedure", "refund-timing", "contact"];
  for (const id of ids) {
    assert.ok(html.includes(`<section class="lg-clause" id="${id}"`), `missing section #${id}`);
    assert.ok(html.includes(`href="#${id}"`), `contents link missing for #${id}`);
  }
});

test("every contents link points at an existing section", () => {
  const links = [...html.matchAll(/<a href="#([^"]+)"><span>/g)].map((m) => m[1]);
  assert.ok(links.length >= 10);
  for (const id of links) {
    assert.ok(html.includes(`id="${id}"`), `contents link target missing: #${id}`);
  }
});

test("statutory references are present", () => {
  assert.match(html, /Consumer Contracts \(Information, Cancellation and Additional Charges\) Regulations 2013/);
  assert.match(html, /Consumer Rights Act/);
  assert.match(html, /within 14 days/);
  assert.match(html, /within 30 days of delivery/);
  assert.match(html, /six months/);
});

test("exchanges are not described because no process has been confirmed", () => {
  assert.equal(html.includes('id="exchanges"'), false);
});

test("contact details match the site footer and contact page", () => {
  assert.ok(footer.includes('email: "uf@info.rabbora.co.uk"'));
  assert.ok(footer.includes('phoneDisplay: "+44 7853 444640"'));
  assert.ok(contact.includes("uf@info.rabbora.co.uk"));
  assert.ok(html.includes('href="mailto:uf@info.rabbora.co.uk"'));
  assert.ok(html.includes('href="tel:+447853444640"'));
  assert.ok(html.includes("50B Victoria Road, Bradford, BD2 2DJ"));
});

test("Terms clause 10 has no placeholder text and matches the Returns page", () => {
  const terms = fs.readFileSync(path.join(root, "terms-and-conditions.html"), "utf8");
  const clause10 = terms.slice(terms.indexOf('id="cancellations"'), terms.indexOf("</section>", terms.indexOf('id="cancellations"')));
  assert.ok(clause10.length > 1000, "clause 10 not found");
  for (const phrase of ["lg-placeholder", "[Clause", "TODO", "to be added"]) {
    assert.equal(clause10.includes(phrase), false, `clause 10 still contains: ${phrase}`);
  }
  for (const id of ["right-to-cancel", "how-to-cancel", "returning-products", "condition-of-returns", "refund-timing", "delivery-charges", "exchanges", "incorrect-size", "bespoke"]) {
    assert.ok(clause10.includes(`id="${id}"`), `clause 10 heading missing: ${id}`);
  }
  assert.ok(clause10.includes("14 days"));
  assert.ok(clause10.includes("Consumer Rights Act 2015"));
});