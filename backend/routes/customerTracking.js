// Rabbora Living — order tracking for customers (Part 3).
// POST /api/track-order  (no login needed; see controllers/customerTrackingController.js)
//
// Rate limits, both per 15 minutes:
//   - 30 lookups per visitor IP address
//   - 10 lookups per order number (stops guessing emails against one order,
//     even from many addresses). Every attempt counts, right or wrong.
// The counts live in this server's memory (see middleware/rateLimit.js).

const express = require("express");
const c = require("../controllers/customerTrackingController");
const { RateLimiter, limitByIp } = require("../middleware/rateLimit");

const router = express.Router();

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const limiters = {
  ip: new RateLimiter({ limit: 30, windowMs: FIFTEEN_MINUTES }),
  orderNumber: new RateLimiter({ limit: 10, windowMs: FIFTEEN_MINUTES }),
};
const TOO_MANY = "Too many attempts. Please wait a few minutes and try again.";

// Counts attempts per order number. Runs before the input is checked, so an
// empty or malformed value is simply not counted here (the controller rejects it).
function limitByOrderNumber(limiter, message) {
  return (req, res, next) => {
    const raw = req.body && typeof req.body.orderNumber === "string"
      ? req.body.orderNumber.trim().toUpperCase().slice(0, 30)
      : "";
    if (!raw) return next();
    const result = limiter.hit("order:" + raw);
    if (result.allowed) return next();
    res.set("Retry-After", String(result.retryAfterSeconds));
    return res.status(429).json({ success: false, code: "TOO_MANY_REQUESTS", message });
  };
}

router.post(
  "/",
  limitByIp(limiters.ip, TOO_MANY),
  limitByOrderNumber(limiters.orderNumber, TOO_MANY),
  c.trackOrder
);

// The live map's position for one parcel. Same checks and the same limits as the lookup.
router.post(
  "/location",
  limitByIp(limiters.ip, TOO_MANY),
  limitByOrderNumber(limiters.orderNumber, TOO_MANY),
  c.trackParcelLocation
);

router.limiters = limiters; // used by the automated tests only

module.exports = router;