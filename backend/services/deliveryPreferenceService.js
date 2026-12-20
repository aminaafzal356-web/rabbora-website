// Rabbora Living — permanent delivery preferences on the customer account (Phase 4, feature 4).
//
//   * One saved set of instructions per customer account (customer_delivery_preferences).
//   * Saving here NEVER changes an existing order. Each order keeps its own
//     instructions (order_delivery_preferences).
//   * An order that has no instructions of its own is shown the account's
//     instructions as a SUGGESTION only (source: "account"). The customer saves
//     it on the order to make it that order's own choice.
//
// Only the signed-in customer can read or change their own preferences; there is
// no admin route for them.

const db = require("../config/db");
const { validationError } = require("../utils/AppError");
const { cleanText } = require("./customerRequestsService");

function bodyOf(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function formatAccount(row) {
  return {
    instructions: row ? row.instructions || null : null,
    safePlace: row ? row.safe_place || null : null,
    updatedAt: row && row.updated_at ? row.updated_at : null,
  };
}

async function getAccountPreferences(userId) {
  const r = await db.query(
    `SELECT instructions, safe_place,
            to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at
       FROM customer_delivery_preferences WHERE user_id = $1`,
    [userId]
  );
  return formatAccount(r.rows[0]);
}

async function saveAccountPreferences(userId, body) {
  const b = bodyOf(body);
  const errors = [];
  const instructions = cleanText(b.instructions, "instructions", "Delivery instructions", 500);
  const safePlace = cleanText(b.safePlace, "safePlace", "Safe place", 200);
  if (instructions.error) errors.push(instructions.error);
  if (safePlace.error) errors.push(safePlace.error);
  if (errors.length) throw validationError(errors);

  await db.query(
    `INSERT INTO customer_delivery_preferences (user_id, instructions, safe_place, updated_at)
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
     ON CONFLICT (user_id) DO UPDATE
       SET instructions = EXCLUDED.instructions,
           safe_place = EXCLUDED.safe_place,
           updated_at = CURRENT_TIMESTAMP`,
    [userId, instructions.value, safePlace.value]
  );
  return getAccountPreferences(userId);
}

// Used by the order preferences screen when an order has no instructions yet.
// Returns null when the account has nothing saved.
async function suggestionFor(userId) {
  if (!userId) return null;
  const saved = await getAccountPreferences(userId);
  if (!saved.instructions && !saved.safePlace) return null;
  return saved;
}

module.exports = {
  getAccountPreferences,
  saveAccountPreferences,
  suggestionFor,
};