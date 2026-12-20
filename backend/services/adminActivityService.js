// Rabbora Living — admin activity audit trail (Phase 4, Batch 1).
//
// Table: admin_activity_log (database/order_support_tickets.sql).
//
// recordAdminAction() writes inside the SAME database transaction as the change
// it describes. If the audit row cannot be written, the change is rolled back,
// so a staff action is never done without its record.
//
// Details hold short facts only: status before and after, an assignee id, a
// message id. Message text, customer details and internal notes are never stored here.

const MAX_TEXT = 40;

// Only these keys may appear in an audit row. Anything else is dropped, so a
// future caller cannot store message text or customer details by accident.
const ALLOWED_KEYS = Object.freeze([
  "from",
  "to",
  "assignedTo",
  "hasText",
  "messageId",
  "noteId",
  "attachments",
  "count",
]);

function safeDetails(details) {
  const out = {};
  if (!details || typeof details !== "object") return out;
  for (const key of ALLOWED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(details, key)) continue;
    const value = details[key];
    if (value === null || typeof value === "boolean") out[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "string" && /^[A-Za-z0-9_ .-]{0,40}$/.test(value)) out[key] = value.slice(0, MAX_TEXT);
  }
  return out;
}

async function recordAdminAction(runner, { actorId, action, entityType, entityId = null, orderId = null, details = {} }) {
  if (!runner || typeof runner.query !== "function") throw new Error("recordAdminAction needs a database client.");
  if (!/^[a-z][a-z._]{2,58}$/.test(action)) throw new Error("Invalid audit action name.");
  if (!/^[a-z_]{3,38}$/.test(entityType)) throw new Error("Invalid audit entity type.");
  await runner.query(
    `INSERT INTO admin_activity_log (actor_user_id, action, entity_type, entity_id, order_id, details)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [actorId, action, entityType, entityId, orderId, JSON.stringify(safeDetails(details))]
  );
}

module.exports = { recordAdminAction, safeDetails };