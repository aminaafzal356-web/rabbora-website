// Rabbora Living — the public site address used in customer email links.
//
// SITE_URL (optional, backend/.env) must be the full https address of the
// site, for example https://rabbora.co.uk. Anything else (http, a bare
// hostname, a localhost address, a trailing path) is ignored and the live
// address is used, so a missing or mistyped setting can never put a
// localhost link into a real customer email.

const DEFAULT_SITE_URL = "https://rabbora.co.uk";

function siteUrl(env = process.env) {
  const raw = String(env.SITE_URL || "").trim().replace(/\/+$/, "");
  return /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/i.test(raw) ? raw : DEFAULT_SITE_URL;
}

// A message for the startup check, or "" when SITE_URL is fine or not set.
function siteUrlProblem(env = process.env) {
  const raw = String(env.SITE_URL || "").trim();
  if (!raw) return "";
  return siteUrl(env) === raw.replace(/\/+$/, "")
    ? ""
    : "SITE_URL must be the full https address of the site, for example https://rabbora.co.uk. The live address is used until it is fixed.";
}

module.exports = { siteUrl, siteUrlProblem, DEFAULT_SITE_URL };