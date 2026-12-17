// Rabbora Living — production hardening checks (Phase 3, Batch 1).
// Pure checks run always. The login rate-limit check needs the test database
// and runs only when RUN_DB_TESTS=1 (like the other database tests).
// This test process does not read backend/.env. routes/auth.js loads
// config/session.js, which refuses to load without SESSION_SECRET, so a
// placeholder is set here when none is exported. It is test-only, never a real
// secret, and the child-process tests below still set their own values.
if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");

const productionCheck = require("../config/productionCheck");
const { buildAllowedOrigins, createOriginGuard } = require("../middleware/originCheck");

const DB_PASSWORD_VALUE = "DB-PASSWORD-NOT-PRINTED-123";

// ---------- Production startup checks (config/productionCheck.js) ----------

test("production refuses to start without a database password", () => {
  const r = productionCheck.evaluate({ NODE_ENV: "production", DB_HOST: "db.example.com" });
  assert.equal(r.fatal.length, 1);
  assert.match(r.fatal[0], /DB_PASSWORD is not set/);
});

test("production with a database password has no fatal problem", () => {
  const r = productionCheck.evaluate({
    NODE_ENV: "production",
    DB_HOST: "db.example.com",
    DB_PASSWORD: DB_PASSWORD_VALUE,
    FRONTEND_ORIGIN: "https://rabbora.co.uk",
  });
  assert.deepEqual(r.fatal, []);
  assert.deepEqual(r.warnings, []);
});

test("a database password value is never printed by the checks", () => {
  const cases = [
    { NODE_ENV: "production", DB_HOST: "localhost", DB_PASSWORD: DB_PASSWORD_VALUE },
    { NODE_ENV: "production", DB_PASSWORD: "   " },
    { NODE_ENV: "development", DB_PASSWORD: DB_PASSWORD_VALUE },
  ];
  for (const env of cases) {
    const r = productionCheck.evaluate(env);
    const text = JSON.stringify(r);
    assert.ok(!text.includes(DB_PASSWORD_VALUE), "the password value is not in any message");
  }
});

test("production warns about a localhost database and a missing FRONTEND_ORIGIN", () => {
  const r = productionCheck.evaluate({ NODE_ENV: "production", DB_HOST: "localhost", DB_PASSWORD: "x" });
  assert.deepEqual(r.fatal, []);
  assert.ok(r.warnings.some((w) => /DB_HOST points to this machine/.test(w)));
  assert.ok(r.warnings.some((w) => /FRONTEND_ORIGIN is not set/.test(w)));
});

test("a non-production NODE_ENV is warned about, and never fatal", () => {
  for (const NODE_ENV of [undefined, "", "development", "staging"]) {
    const r = productionCheck.evaluate({ NODE_ENV });
    assert.deepEqual(r.fatal, [], `NODE_ENV=${NODE_ENV} is not fatal`);
    assert.ok(r.warnings.some((w) => /NODE_ENV is not production/.test(w)), `NODE_ENV=${NODE_ENV} is warned`);
  }
});

// ---------- Which websites may call the API (middleware/originCheck.js) ----------

test("production never allows this server's own development address (localhost:PORT)", () => {
  const { origins } = buildAllowedOrigins({
    port: 5000,
    isProduction: true,
    frontendOrigin: "https://www.rabbora.co.uk",
    siteOrigin: "https://rabbora.co.uk",
  });
  assert.ok(!origins.includes("http://localhost:5000") && !origins.includes("http://127.0.0.1:5000"), "no dev server origin");
  assert.ok(origins.includes("http://localhost:5500"), "the Live Server address is kept, as before");
  assert.ok(origins.includes("https://rabbora.co.uk"), "the live site is always allowed");
  assert.ok(origins.includes("https://www.rabbora.co.uk"), "FRONTEND_ORIGIN entries are allowed");
});

test("production keeps the live site allowed even when FRONTEND_ORIGIN is empty", () => {
  const { origins } = buildAllowedOrigins({ port: 5000, isProduction: true, frontendOrigin: "", siteOrigin: "https://rabbora.co.uk" });
  assert.ok(origins.includes("https://rabbora.co.uk"));
  assert.ok(!origins.includes("http://localhost:5000"));
});

test("development keeps the local Live Server and this server allowed (unchanged)", () => {
  const { origins } = buildAllowedOrigins({ port: 5000, isProduction: false, frontendOrigin: "", siteOrigin: "https://rabbora.co.uk" });
  assert.ok(origins.includes("http://localhost:5500"));
  assert.ok(origins.includes("http://localhost:5000"));
  assert.ok(!origins.includes("https://rabbora.co.uk"), "the live site is not added in development");
});

test("production refuses a data change from this server's development address", async () => {
  const origins = buildAllowedOrigins({ port: 5000, isProduction: true, siteOrigin: "https://rabbora.co.uk" }).origins;
  const [cors, guard] = createOriginGuard(origins);
  const app = express();
  app.use(cors, guard);
  app.post("/probe", (req, res) => res.json({ ok: true }));
  const server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  try {
    const bad = await fetch(`http://127.0.0.1:${port}/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:5000" },
      body: "{}",
    });
    assert.equal(bad.status, 403);
    const good = await fetch(`http://127.0.0.1:${port}/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://rabbora.co.uk" },
      body: "{}",
    });
    assert.equal(good.status, 200);
  } finally {
    server.close();
  }
});

// ---------- Env template (.env.example) ----------

test("the env template documents the live-host settings, with no secret values", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8");
  for (const name of ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD", "SESSION_SECRET", "FRONTEND_ORIGIN"]) {
    assert.ok(new RegExp(`^${name}=`, "m").test(text), `${name} is documented`);
    const line = text.split("\n").find((l) => l.startsWith(`${name}=`));
    assert.equal(line, `${name}=`, `${name} is left empty in the template`);
  }
});

// ---------- Login rate limit (routes/auth.js) ----------

const dbTest = process.env.RUN_DB_TESTS === "1" ? test : test.skip;

function resetLoginLimits(authRouter) {
  for (const l of Object.values(authRouter.loginLimiters)) l.reset();
}

dbTest("login is refused after 10 failed attempts for one email from one address, then 429", async () => {
  const authRouter = require("../routes/auth");
  const db = require("../config/db");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  const server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  resetLoginLimits(authRouter);
  const email = `limit-${Date.now()}@example.test`;
  try {
    const statuses = [];
    for (let i = 0; i < 11; i += 1) {
      const r = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "WrongPassword1!" }),
      });
      statuses.push(r.status);
      if (i === 10) {
        const body = await r.json();
        assert.equal(body.code, "TOO_MANY_REQUESTS");
        assert.ok(r.headers.get("retry-after"), "Retry-After is sent");
      }
    }
    assert.ok(statuses.slice(0, 10).every((s) => s !== 429), `first 10 attempts are not limited: ${statuses}`);
    assert.equal(statuses[10], 429, "the 11th attempt is refused");
  } finally {
    resetLoginLimits(authRouter);
    server.close();
  }
});

after(async () => {
  try {
    const db = require("../config/db");
    await db.pool.end();
  } catch (err) {
    // The pool may never have been opened by the pure checks.
  }
});

// ---------- Rate limiter: checking does not count ----------

test("peek() reports a used-up limit without counting another hit", () => {
  const { RateLimiter } = require("../middleware/rateLimit");
  const l = new RateLimiter({ limit: 2, windowMs: 60000 });
  assert.equal(l.peek("k").allowed, true, "nothing recorded yet");
  l.hit("k");
  l.hit("k");
  assert.equal(l.peek("k").allowed, false, "two hits used the limit");
  assert.equal(l.peek("k").allowed, false, "peek does not change the count");
  assert.equal(l.peek("other").allowed, true, "other keys are independent");
  l.reset();
});

// ---------- Registration rate limit (routes/auth.js) ----------

test("registration is refused after 10 attempts from one address, before any validation or database work", async () => {
  const authRouter = require("../routes/auth");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  const server = http.createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  authRouter.registerLimiter.reset();
  try {
    const statuses = [];
    for (let i = 0; i < 11; i += 1) {
      // An empty body fails validation, so no account is ever created here.
      const r = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      statuses.push(r.status);
    }
    assert.ok(statuses.slice(0, 10).every((s) => s === 400), `first 10 reach validation: ${statuses}`);
    assert.equal(statuses[10], 429, "the 11th attempt is refused");
  } finally {
    authRouter.registerLimiter.reset();
    server.close();
  }
});

// ---------- Static-file restrictions (real server, real HTTP) ----------

test("the public website serves its pages, and never the backend, env, SQL, tests or Git data", async () => {
  const { spawn } = require("child_process");
  const port = 5800 + Math.floor(Math.random() * 150);
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: {
      ...process.env,
      NODE_ENV: "development",
      PORT: String(port),
      SESSION_SECRET: "test-only-session-secret-for-static-check-0123456789",
      DB_HOST: "127.0.0.1",
      DB_PORT: "1",
      DB_NAME: "rabbora_unreachable_for_static_test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 20000);
      child.stdout.on("data", (d) => {
        if (String(d).includes("running on")) { clearTimeout(timer); resolve(); }
      });
      child.on("exit", () => { clearTimeout(timer); reject(new Error("server exited early")); });
    });
    const base = `http://127.0.0.1:${port}`;
    const home = await fetch(`${base}/index.html`);
    assert.equal(home.status, 200, "the homepage is served");

    const blocked = [
      "/.env", "/backend/.env", "/backend/.env.example", "/.git/config", "/package.json",
      "/backend/server.js", "/backend/config/productionCheck.js", "/backend/tests/production-hardening.test.js",
      "/backend/database/order_phase2_requests.sql", "/backend/database/order_tracking_parcel_locations_rollback.sql",
      "/backend/services/paymentService.js", "/backend/node_modules/express/package.json",
    ];
    for (const p of blocked) {
      const r = await fetch(`${base}${p}`);
      assert.notEqual(r.status, 200, `${p} must not be served (got ${r.status})`);
      const body = await r.text();
      assert.ok(!/STRIPE_|SESSION_SECRET|DB_PASSWORD|require\(|CREATE TABLE/.test(body), `${p} returns no secret or source text`);
    }
  } finally {
    child.kill();
  }
});

// ---------- Migration and rollback naming (static) ----------

test("every rollback uses the short timestamp stamp, so renamed names stay under 63 characters", () => {
  const dir = path.join(__dirname, "..", "database");
  const rollbacks = fs.readdirSync(dir).filter((f) => f.endsWith("_rollback.sql"));
  assert.ok(rollbacks.length >= 5, "the rollback files are found");
  for (const f of rollbacks) {
    const sql = fs.readFileSync(path.join(dir, f), "utf8");
    assert.doesNotMatch(sql, /MISSUS/, `${f} does not use the long microsecond stamp`);
    for (const m of sql.matchAll(/to_char\(clock_timestamp\(\), '([^']+)'\)/g)) {
      assert.equal(m[1], "YYYYMMDDHH24MISS", `${f} uses the 14-digit stamp`);
    }
    for (const m of sql.matchAll(/substr\(md5\(random\(\)::text\), 1, (\d+)\)/g)) {
      assert.ok(Number(m[1]) <= 4, `${f} uses at most 4 random characters`);
    }
  }
});

test("no SQL file in the database folder writes a literal identifier longer than 63 characters", () => {
  const dir = path.join(__dirname, "..", "database");
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".sql"))) {
    const sql = fs.readFileSync(path.join(dir, f), "utf8").replace(/--.*$/gm, "");
    const long = (sql.match(/\b[a-z_][a-z0-9_]{63,}\b/g) || []);
    assert.deepEqual(long, [], `${f} has no identifier over 63 characters`);
  }
});

// ---------- Public diagnostics in production (real server) ----------

test("production hides the database test route and reveals nothing about the database", async () => {
  const { spawn } = require("child_process");
  const port = 5950 + Math.floor(Math.random() * 40);
  // Test-database settings must not reach a production start (the server refuses them).
  const prodEnv = { ...process.env };
  for (const k of ["ORDER_TRACKING_TEST_DB", "RUN_DB_TESTS", "NEWSLETTER_TEST_DB", "NOTIFICATIONS_TEST_DB"]) delete prodEnv[k];
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: {
      ...prodEnv,
      NODE_ENV: "production",
      PORT: String(port),
      SESSION_SECRET: "test-only-session-secret-for-prod-route-check-0123456789",
      DB_HOST: "127.0.0.1",
      DB_PORT: "1",
      DB_NAME: "rabbora_unreachable_route_check",
      DB_PASSWORD: "test-only-password-not-real",
      SITE_URL: "https://rabbora.co.uk",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 20000);
      child.stdout.on("data", (d) => {
        if (String(d).includes("running on")) { clearTimeout(timer); resolve(); }
      });
      child.on("exit", () => { clearTimeout(timer); reject(new Error("server exited early")); });
    });
    let r;
    try {
      r = await fetch(`http://127.0.0.1:${port}/api/db-test`);
    } catch (err) {
      throw new Error(`fetch failed on port ${port}: ${err.cause ? err.cause.code || err.cause.message : err.message}`);
    }
    const text = await r.text();
    assert.equal(r.status, 404, "the route answers as unknown in production");
    assert.ok(!/PostgreSQL|ECONN|28P01|DB_CONNECTION/i.test(text), "no database detail is returned");
  } finally {
    child.kill();
  }
});