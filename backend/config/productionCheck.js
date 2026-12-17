// Rabbora Living — startup checks for production-only requirements.
//
// Pure and read-only: it never reads a database, never connects to anything,
// and never prints a value. It only names the setting that is missing.
//
// Rules:
//   * Fatal (the server refuses to start): production without a database
//     password. A live database must never run without one.
//   * Warnings: anything that would silently make the live site behave like
//     a development site, or send requests to the wrong place.

function isSet(value) {
  return String(value == null ? "" : value).trim() !== "";
}

function evaluate(env = process.env) {
  const fatal = [];
  const warnings = [];
  const production = String(env.NODE_ENV || "").trim() === "production";

  if (!production) {
    warnings.push(
      "NODE_ENV is not production. Development settings are in use: session cookies are not Secure " +
      "and local development websites are allowed. Set NODE_ENV=production on the live host."
    );
    return { production, fatal, warnings };
  }

  if (!isSet(env.DB_PASSWORD)) {
    fatal.push("NODE_ENV is production but DB_PASSWORD is not set. Set the live database password in the hosting panel.");
  }

  const dbHost = String(env.DB_HOST || "").trim();
  if (!dbHost) {
    warnings.push("DB_HOST is not set. The database address defaults to localhost, which is wrong on the live site. Set DB_HOST in the hosting panel.");
  } else if (/^(localhost|127\.0\.0\.1|::1)$/i.test(dbHost)) {
    warnings.push("DB_HOST points to this machine (localhost). Check that the live database address is set in the hosting panel.");
  }

  if (!isSet(env.FRONTEND_ORIGIN)) {
    warnings.push("FRONTEND_ORIGIN is not set. Only the site address in SITE_URL is allowed to make changes through the API.");
  }

  return { production, fatal, warnings };
}

module.exports = { evaluate };