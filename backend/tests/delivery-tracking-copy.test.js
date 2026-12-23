"use strict";
// Static checks for the Track Your Order section on delivery.html.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const html = fs.readFileSync(path.join(root, "delivery.html"), "utf8");
const section = (html.match(/<section class="delivery-section delivery-section--tint" id="delivery-track"[\s\S]*?<\/section>/) || [""])[0];

test("Track Your Order section exists", () => {
  assert.ok(section, "section#delivery-track missing");
  assert.match(section, /<h2 id="deliveryTrackHeading">Track Your Order<\/h2>/);
});

test("section links to the real tracking page and the contact fallback", () => {
  assert.match(section, /href="track-order\.html"/);
  assert.match(section, /href="contact\.html"/);
  assert.ok(fs.existsSync(path.join(root, "track-order.html")));
  assert.ok(fs.existsSync(path.join(root, "contact.html")));
});

test("section lists only the implemented parcel stages", () => {
  for (const stage of ["Order received", "Confirmed", "Processing", "Packed", "Dispatched", "In transit", "Out for delivery", "Delivered"]) {
    assert.ok(section.includes(stage), `missing stage: ${stage}`);
  }
});

test("section makes no live GPS or email-tracking claims and states the disclaimer", () => {
  assert.ok(section.includes("not live GPS"));
  assert.ok(section.includes("Tracking updates depend on the courier information we receive, so they are not live GPS."));
  assert.doesNotMatch(section, /(?<!not )live (gps|location|tracking|map)/i);
  assert.doesNotMatch(section, /tracking (email|notification)|email (update|notification)s?/i);
});