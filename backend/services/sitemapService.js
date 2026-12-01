// Rabbora Living — sitemap.xml and robots.txt (search engine pages).
//
// Lists only public pages that can be found in the website folder and that
// do not say "noindex". Admin pages, login/register, cart, checkout, account,
// wishlist and the API are never listed and are disallowed in robots.txt.
//
// Product pages are NOT listed. The site shows each product inside its
// category page at an address with a fragment, for example
// tv-beds.html#/tv-bed-4. The part after "#" is never a separate page for
// search engines, so those addresses cannot go in a sitemap.
//
// Every address uses the canonical HTTPS origin below and the file name the
// server actually serves (for example tv-beds.html).

const fs = require("fs");
const path = require("path");

const SITE_ORIGIN = "https://rabbora.co.uk";

const HOMEPAGE = "index.html";

// Category / collection pages (the product listings).
const CATEGORY_PAGES = [
  "ottoman-beds.html",
  "solid-base-ottomans.html",
  "high-headboard-beds.html",
  "tv-beds.html",
  "storage-drawers.html",
  "kids-beds.html",
  "mattresses.html",
  "sofas.html",
  "bed-frames.html",
  "non-storage-bed-frames.html",
  "rapid-delivery-beds.html",
  "blanket-boxes.html",
  "best-sellers.html",
];

// Other public information pages.
const OTHER_PUBLIC_PAGES = [
  "about.html",
  "contact.html",
  "delivery.html",
  "faqs.html",
  "reviews.html",
  "warranty.html",
  "terms-and-conditions.html",
  "fabric-samples.html",
];

// Pages that must never be listed. Kept here so a test can prove it.
const NEVER_LISTED = [
  "account.html",
  "cart.html",
  "checkout.html",
  "wishlist.html",
  "register.html",
  "forget-password.html",
  "reset-password.html",
  "newsletter.html",
];

const ROBOTS_TXT = [
  "User-agent: *",
  "Disallow: /admin/",
  "Disallow: /api/",
  "Disallow: /backend/",
  "Disallow: /account.html",
  "Disallow: /cart.html",
  "Disallow: /checkout.html",
  "Disallow: /wishlist.html",
  "Disallow: /register.html",
  "Disallow: /forget-password.html",
  "Disallow: /reset-password.html",
  "Allow: /",
  "",
  `Sitemap: ${SITE_ORIGIN}/sitemap.xml`,
  "",
].join("\n");

function pageUrl(file) {
  return file === HOMEPAGE ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}/${file}`;
}

// True when the page file exists in the website folder and does not
// carry a "noindex" robots meta tag.
function isIndexable(frontendDir, file) {
  const full = path.join(frontendDir, file);
  if (!fs.existsSync(full)) return false;
  const html = fs.readFileSync(full, "utf8");
  return !/<meta[^>]+name=["']robots["'][^>]*noindex/i.test(html);
}

// The public pages that are really present and indexable, in sitemap order.
function listPublicPages(frontendDir) {
  const files = [HOMEPAGE, ...CATEGORY_PAGES, ...OTHER_PUBLIC_PAGES];
  return files
    .filter((file) => isIndexable(frontendDir, file))
    .map((file) => ({ file, url: pageUrl(file) }));
}

function escapeXml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildSitemapXml(pages) {
  const urls = pages
    .map((page) => `  <url>\n    <loc>${escapeXml(page.url)}</loc>\n  </url>`)
    .join("\n");
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    (urls ? urls + "\n" : "") +
    "</urlset>\n"
  );
}

// The sitemap is built once per server start (it reads the page files once).
// A restart after a deploy picks up any page added or removed.
const cache = new Map();

function sitemapFor(frontendDir) {
  if (!cache.has(frontendDir)) {
    cache.set(frontendDir, buildSitemapXml(listPublicPages(frontendDir)));
  }
  return cache.get(frontendDir);
}

module.exports = {
  SITE_ORIGIN,
  HOMEPAGE,
  CATEGORY_PAGES,
  OTHER_PUBLIC_PAGES,
  NEVER_LISTED,
  ROBOTS_TXT,
  pageUrl,
  isIndexable,
  listPublicPages,
  buildSitemapXml,
  sitemapFor,
};