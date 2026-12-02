// Rabbora Living — order tracking for customers (Part 3).
// POST /api/track-order  { orderNumber, email }
//   200 { success, order, progress, parcels }
//   400 VALIDATION_ERROR with errors: [{ field, message }]  (input format only)
//   404 TRACKING_NOT_FOUND  (same answer for a wrong order number, a wrong
//                            email, or both)
//   429 TOO_MANY_REQUESTS   (rate limits: see routes/customerTracking.js)

const service = require("../services/customerTrackingService");
const { validationError } = require("../utils/AppError");
const { EMAIL_PATTERN } = require("../utils/validate");

// Order numbers look like RB261201-1001 (the shop creates them this way).
const ORDER_NUMBER_PATTERN = /^RB\d{6}-\d{1,10}$/;
const MAX_ORDER_NUMBER = 30;
const MAX_EMAIL = 254;

// Checks the two fields and returns them cleaned (trimmed, upper/lower case).
// The format check only rejects values that cannot be an order number or an
// email address, so it never reveals anything about stored orders.
function checkLookup(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const errors = [];

  const orderNumber = typeof b.orderNumber === "string" ? b.orderNumber.trim().toUpperCase() : "";
  if (!orderNumber) {
    errors.push({ field: "orderNumber", message: "Please enter your order number." });
  } else if (orderNumber.length > MAX_ORDER_NUMBER || !ORDER_NUMBER_PATTERN.test(orderNumber)) {
    errors.push({
      field: "orderNumber",
      message: "Please check your order number. It starts with RB and is shown in your confirmation email.",
    });
  }

  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!email) {
    errors.push({ field: "email", message: "Please enter the email address used for this order." });
  } else if (email.length > MAX_EMAIL || !EMAIL_PATTERN.test(email)) {
    errors.push({ field: "email", message: "Please enter a valid email address." });
  }

  if (errors.length) throw validationError(errors);
  return { orderNumber, email };
}

async function trackOrder(req, res) {
  const { orderNumber, email } = checkLookup(req.body);
  const result = await service.findOrderTracking(orderNumber, email);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, ...result });
}

module.exports = { checkLookup, trackOrder, ORDER_NUMBER_PATTERN };