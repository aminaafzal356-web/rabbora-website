// Rabbora Living — customer Delivery settings layout (account.html + account-delivery-settings.css).
//
// Regression checks for the redesign: every control the script uses still exists,
// buttons have their labels, the panel contains no admin markup, the responsive
// breakpoints are present, and the on-page limits match the server. Real layout
// and clicks were checked in a browser at desktop, tablet and phone widths.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const html = fs.readFileSync(path.join(ROOT, "account.html"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "account-delivery-settings.css"), "utf8");
const js = fs.readFileSync(path.join(ROOT, "account-delivery-settings.js"), "utf8");
const service = fs.readFileSync(path.join(__dirname, "..", "services", "deliveryPreferenceService.js"), "utf8");

function deliveryPanel() {
  const start = html.indexOf('id="accountPanelDelivery"');
  assert.ok(start > 0, "the Delivery panel exists in account.html");
  const end = html.indexOf("<!-- Notifications -->", start);
  assert.ok(end > start, "the Delivery panel ends before the Notifications panel");
  return html.slice(start, end);
}

test("every element id the script uses exists in the Delivery panel", () => {
  const panel = deliveryPanel();
  const ids = [...js.matchAll(/byId\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(ids.length >= 10, "the script looks up its elements by id");
  for (const id of ids) {
    assert.ok(panel.includes(`id="${id}"`), `#${id} is in the Delivery panel`);
  }
});

test("the script's tab and the panel are linked", () => {
  assert.ok(html.includes('id="accountTabDelivery"') && html.includes('data-account-tab="delivery"'));
  assert.ok(html.includes('aria-labelledby="accountTabDelivery"'));
  assert.match(js, /querySelector\('\[data-account-tab="delivery"\]'\)/);
});

test("the panel has a clear heading and labelled sections", () => {
  const panel = deliveryPanel();
  assert.match(panel, /<h3 class="ads-head__title">Delivery settings<\/h3>/);
  assert.match(panel, /<h4 class="ads-card__title" id="adsInstructionsTitle">Delivery instructions<\/h4>/);
  assert.match(panel, /<h4 class="ads-card__title" id="adsSmsTitle">SMS messages<\/h4>/);
  assert.equal((panel.match(/class="ads-card"/g) || []).length, 2, "two cards: instructions and SMS");
});

test("every visible button has a label", () => {
  const panel = deliveryPanel();
  const buttons = [...panel.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)];
  assert.ok(buttons.length >= 3, "the panel has its buttons");
  for (const [, label] of buttons) {
    assert.ok(label.trim().length > 0, "a button has text");
  }
  assert.match(panel, /id="accountDeliveryPrefSave"[^>]*>Save instructions</, "Save instructions label");
  assert.match(panel, /id="accountSmsSave"[^>]*>Turn on SMS</, "Turn on SMS label");
  assert.match(panel, /id="accountSmsWithdraw"[^>]*>Turn off SMS</, "Turn off SMS label");
});

test("the Delivery panel has no admin markup or admin navigation", () => {
  const panel = deliveryPanel();
  assert.doesNotMatch(panel, /admin/i, "no admin classes, ids or links");
  assert.doesNotMatch(panel, /adminSidebar|admin-sidebar|admin-topbar/);
});

test("field hints match the server limits", () => {
  const instructions = service.match(/cleanText\(b\.instructions, "instructions", "[^"]+", (\d+)\)/);
  const safePlace = service.match(/cleanText\(b\.safePlace, "safePlace", "[^"]+", (\d+)\)/);
  assert.ok(instructions && safePlace, "the server declares both limits");
  const panel = deliveryPanel();
  assert.ok(panel.includes(`maxlength="${instructions[1]}"`), "instructions maxlength matches the server");
  assert.ok(panel.includes(`Up to ${instructions[1]} characters.`), "instructions hint matches the server");
  assert.ok(panel.includes(`maxlength="${safePlace[1]}"`), "safe place maxlength matches the server");
  assert.ok(panel.includes(`Up to ${safePlace[1]} characters.`), "safe place hint matches the server");
});

test("the stylesheet has the phone, tablet and desktop breakpoints", () => {
  assert.match(css, /@media \(max-width: 639px\)/, "phone rules");
  assert.match(css, /@media \(min-width: 640px\) and \(max-width: 959px\)/, "tablet rules");
  assert.match(css, /@media \(min-width: 960px\)/, "desktop two-column rule");
});

test("the stylesheet uses the customer site colours, not the admin tokens", () => {
  assert.doesNotMatch(css, /--a-/, "no admin colour tokens");
  assert.match(css, /var\(--color-forest/, "uses the site forest green");
  assert.match(css, /var\(--color-brass/, "uses the site brass accent");
});

test("the redesign keeps the existing form classes the script relies on", () => {
  for (const cls of ["ads-form", "ads-field", "ads-check", "ads-status", "ads-message", "ads-actions"]) {
    assert.ok(css.includes(`.${cls}`), `.${cls} is styled`);
  }
  assert.match(css, /\.ads-message\.is-error/, "error messages have a style");
  assert.match(css, /\.ads-form\[hidden\]/, "hidden forms stay hidden");
});