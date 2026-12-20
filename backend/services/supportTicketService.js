// Rabbora Living — delivery support tickets (Phase 4, Batch 1, feature 1).
//
// Builds on the Phase 2 issue table (order_issues). A ticket is one row in
// order_issues plus its thread in order_issue_messages and any images in
// order_issue_attachments. Database: database/order_support_tickets.sql.
//
// Who sees what:
//   * Customer: their own orders only (the same 404 as a missing order for anyone
//     else). They see replies from Rabbora, status events and their own messages.
//     They never see internal notes, staff names, the audit trail or assignees.
//   * Staff (role admin): every ticket. They see internal notes, the full thread,
//     the assignee and the audit trail of their own actions.
//
// Rules that apply everywhere:
//   * Every write runs in one transaction and locks the rows it changes.
//   * Every staff action writes its audit row in the same transaction.
//   * Customer notifications are written only AFTER the transaction commits, so
//     a notification failure can never undo a ticket change.
//   * A status change must be one of the moves in SUPPORT_TRANSITIONS.
//   * Repeated submissions with the same clientToken return the original record.
//   * Images are checked by their bytes (see proofOfDeliveryService.parseDataUrl).
//     They are stored in the database and served only through a login check.

const db = require("../config/db");
const { AppError, validationError } = require("../utils/AppError");
const { withTransaction } = require("../utils/transaction");
const {
  ownedOrder,
  parcelByNumber,
  parcelNumberFrom,
  cleanText,
} = require("./customerRequestsService");
const { parseDataUrl } = require("./proofOfDeliveryService");
const { recordAdminAction } = require("./adminActivityService");
const { notifyCustomer } = require("./customerNotificationService");

const CATEGORY_LABELS = Object.freeze({
  damaged: "Damaged furniture or packaging",
  missing_item: "Missing item",
  wrong_item: "Wrong item",
  late: "Delayed delivery",
  delivery_driver: "Delivery driver conduct",
  other: "General complaint",
  missing_parcel: "Missing parcel",
  failed_delivery: "Failed delivery attempt",
  incorrect_delivery_info: "Incorrect delivery information",
});
const SUPPORT_CATEGORIES = Object.freeze(Object.keys(CATEGORY_LABELS));

// "in_review" is the database value for "In Progress" (kept from Phase 2).
const STATUS_LABELS = Object.freeze({
  open: "Open",
  in_review: "In Progress",
  awaiting_customer: "Awaiting Customer",
  resolved: "Resolved",
  closed: "Closed",
});
const SUPPORT_STATUSES = Object.freeze(Object.keys(STATUS_LABELS));

// Moves a member of staff may make. Anything else is refused with 409.
const SUPPORT_TRANSITIONS = Object.freeze({
  open: ["in_review", "awaiting_customer", "resolved", "closed"],
  in_review: ["awaiting_customer", "resolved", "closed"],
  awaiting_customer: ["in_review", "resolved", "closed"],
  resolved: ["closed", "in_review"],
  closed: ["open"],
});

// Moves made automatically when the customer replies.
// A closed ticket cannot take a customer reply: it must be reopened first.
const REPLY_REOPENS_FROM = Object.freeze(["awaiting_customer", "resolved"]);

const MAX_ATTACHMENTS = 3;
const CLIENT_TOKEN_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TS = (col) => `to_char(${col}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

function fail(status, code, message) {
  return new AppError(status, code, message);
}

function bodyOf(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function staffName(first, last) {
  const name = [first, last].filter(Boolean).join(" ").trim();
  return name || "Staff member";
}

function clientTokenFrom(raw) {
  if (raw === undefined || raw === null || raw === "") return { value: null, error: null };
  if (typeof raw !== "string" || !CLIENT_TOKEN_PATTERN.test(raw)) {
    return { value: null, error: { field: "clientToken", message: "The request token is not valid. Please try again." } };
  }
  return { value: raw, error: null };
}

// Turns the attachments array into parsed images. Returns { value, error }.
function attachmentsFrom(raw) {
  if (raw === undefined || raw === null) return { value: [], error: null };
  if (!Array.isArray(raw) || raw.length > MAX_ATTACHMENTS) {
    return { value: null, error: { field: "attachments", message: `You can attach up to ${MAX_ATTACHMENTS} images.` } };
  }
  const files = [];
  for (const item of raw) {
    try {
      files.push(parseDataUrl(item && typeof item === "object" ? item.dataUrl : undefined));
    } catch (err) {
      const message = err.errors && err.errors[0] ? err.errors[0].message : "An attached image is not valid.";
      return { value: null, error: { field: "attachments", message } };
    }
  }
  return { value: files, error: null };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const ISSUE_BASE = `
  SELECT i.id, i.order_id, i.assigned_to, s.parcel_number, i.category, i.description, i.status,
         i.admin_resolution, ${TS("i.created_at")} AS created_at, ${TS("i.updated_at")} AS updated_at,
         ${TS("i.resolved_at")} AS resolved_at, ${TS("i.last_activity_at")} AS last_activity_at,
         o.order_number, o.user_id AS customer_id,
         c.first_name AS customer_first, c.last_name AS customer_last, c.email AS customer_email,
         a.first_name AS assignee_first, a.last_name AS assignee_last
    FROM order_issues i
    JOIN orders o ON o.id = i.order_id
    LEFT JOIN order_shipments s ON s.id = i.shipment_id
    LEFT JOIN users c ON c.id = o.user_id
    LEFT JOIN users a ON a.id = i.assigned_to`;

function summaryFields(row) {
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    parcelNumber: row.parcel_number === null || row.parcel_number === undefined ? null : Number(row.parcel_number),
    category: row.category,
    categoryLabel: CATEGORY_LABELS[row.category] || row.category,
    description: row.description,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status] || row.status,
    adminResolution: row.admin_resolution || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at || null,
    lastActivityAt: row.last_activity_at,
    canReply: row.status !== "closed",
  };
}

function formatCustomerSummary(row) {
  return summaryFields(row);
}

function formatStaffSummary(row) {
  return {
    ...summaryFields(row),
    orderNumber: row.order_number,
    assignedTo: row.assigned_to ? { id: Number(row.assigned_to), name: staffName(row.assignee_first, row.assignee_last) } : null,
    customer: row.customer_id
      ? { name: [row.customer_first, row.customer_last].filter(Boolean).join(" ").trim() || "Customer", email: row.customer_email }
      : null,
  };
}

async function attachmentsByMessage(runner, issueId, basePath) {
  const r = await runner.query(
    `SELECT id, message_id, mime_type, size_bytes FROM order_issue_attachments WHERE issue_id = $1 ORDER BY id`,
    [issueId]
  );
  const map = new Map();
  for (const row of r.rows) {
    const key = String(row.message_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({
      id: Number(row.id),
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      url: `${basePath}/attachments/${Number(row.id)}`,
    });
  }
  return map;
}

// Customer view of the thread: no internal notes, no staff names.
async function customerThread(runner, issueId, orderId) {
  const base = `/api/orders/${orderId}/issues/${issueId}`;
  const attachments = await attachmentsByMessage(runner, issueId, base);
  const r = await runner.query(
    `SELECT m.id, m.author_role, m.kind, m.body, ${TS("m.created_at")} AS created_at
       FROM order_issue_messages m
      WHERE m.issue_id = $1 AND m.kind <> 'internal_note'
      ORDER BY m.created_at, m.id`,
    [issueId]
  );
  return r.rows.map((row) => ({
    id: Number(row.id),
    from: row.kind === "event" ? "system" : row.author_role === "customer" ? "customer" : "support",
    kind: row.kind === "event" ? "event" : "message",
    body: row.body,
    createdAt: row.created_at,
    attachments: attachments.get(String(row.id)) || [],
  }));
}

async function customerDetail(runner, issueId, orderId) {
  const r = await runner.query(`${ISSUE_BASE} WHERE i.id = $1 AND i.order_id = $2`, [issueId, orderId]);
  if (!r.rows[0]) throw fail(404, "ISSUE_NOT_FOUND", "Issue not found.");
  return { ...formatCustomerSummary(r.rows[0]), messages: await customerThread(runner, issueId, orderId) };
}

async function listIssues(orderId, user) {
  await ownedOrder(db, orderId, user);
  const r = await db.query(
    `${ISSUE_BASE} WHERE i.order_id = $1 ORDER BY i.created_at DESC, i.id DESC`,
    [orderId]
  );
  return r.rows.map(formatCustomerSummary);
}

async function getIssue(orderId, issueId, user) {
  await ownedOrder(db, orderId, user);
  return customerDetail(db, issueId, orderId);
}

// ---------------------------------------------------------------------------
// Customer writes
// ---------------------------------------------------------------------------

async function saveAttachments(client, { issueId, messageId, orderId, userId, files }) {
  for (const f of files) {
    await client.query(
      `INSERT INTO order_issue_attachments (issue_id, message_id, order_id, uploaded_by, mime_type, size_bytes, content)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [issueId, messageId, orderId, userId, f.mimeType, f.buffer.length, f.buffer]
    );
  }
}

async function reportIssue(orderId, user, body) {
  const b = bodyOf(body);
  const errors = [];
  if (!SUPPORT_CATEGORIES.includes(b.category)) errors.push({ field: "category", message: "Choose a reason from the list." });
  const description = cleanText(b.description, "description", "Description", 2000, true);
  if (description.error) errors.push(description.error);
  else if (description.value && description.value.length < 10) {
    errors.push({ field: "description", message: "Describe the problem in at least 10 characters." });
  }
  let parcelNumber = null;
  if (b.parcelNumber !== undefined && b.parcelNumber !== null && b.parcelNumber !== "") {
    parcelNumber = parcelNumberFrom(b.parcelNumber);
    if (parcelNumber === null) errors.push({ field: "parcelNumber", message: "Choose a parcel from your order." });
  }
  const token = clientTokenFrom(b.clientToken);
  if (token.error) errors.push(token.error);
  const files = attachmentsFrom(b.attachments);
  if (files.error) errors.push(files.error);
  if (errors.length) throw validationError(errors);

  return withTransaction(async (client) => {
    await ownedOrder(client, orderId, user, { lock: true, ownerOnly: true });
    if (token.value) {
      const dup = await client.query("SELECT id FROM order_issues WHERE order_id = $1 AND client_token = $2", [orderId, token.value]);
      if (dup.rows[0]) return { issue: await customerDetail(client, Number(dup.rows[0].id), orderId), duplicate: true };
    }
    let shipmentId = null;
    if (parcelNumber !== null) {
      const parcel = await parcelByNumber(client, orderId, parcelNumber);
      if (!parcel) throw validationError([{ field: "parcelNumber", message: "Choose a parcel from your order." }]);
      shipmentId = parcel.id;
    }
    const inserted = await client.query(
      `INSERT INTO order_issues (order_id, shipment_id, user_id, category, description, client_token, last_activity_at)
       VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP) RETURNING id`,
      [orderId, shipmentId, user.id, b.category, description.value, token.value]
    );
    const issueId = Number(inserted.rows[0].id);
    const message = await client.query(
      `INSERT INTO order_issue_messages (issue_id, order_id, author_user_id, author_role, kind, body)
       VALUES ($1, $2, $3, 'customer', 'message', $4) RETURNING id`,
      [issueId, orderId, user.id, description.value]
    );
    await saveAttachments(client, { issueId, messageId: Number(message.rows[0].id), orderId, userId: user.id, files: files.value });
    return { issue: await customerDetail(client, issueId, orderId), duplicate: false };
  });
}

async function lockIssueForOrder(client, issueId, orderId) {
  const r = await client.query(
    "SELECT id, order_id, status FROM order_issues WHERE id = $1 AND order_id = $2 FOR UPDATE",
    [issueId, orderId]
  );
  if (!r.rows[0]) throw fail(404, "ISSUE_NOT_FOUND", "Issue not found.");
  return r.rows[0];
}

async function customerReply(orderId, issueId, user, body) {
  const b = bodyOf(body);
  const errors = [];
  const text = cleanText(b.message, "message", "Message", 2000, true);
  if (text.error) errors.push(text.error);
  const token = clientTokenFrom(b.clientToken);
  if (token.error) errors.push(token.error);
  const files = attachmentsFrom(b.attachments);
  if (files.error) errors.push(files.error);
  if (errors.length) throw validationError(errors);

  return withTransaction(async (client) => {
    await ownedOrder(client, orderId, user, { lock: true, ownerOnly: true });
    const issue = await lockIssueForOrder(client, issueId, orderId);
    if (token.value) {
      const dup = await client.query(
        "SELECT id FROM order_issue_messages WHERE issue_id = $1 AND client_token = $2",
        [issueId, token.value]
      );
      if (dup.rows[0]) return { issue: await customerDetail(client, issueId, orderId), duplicate: true };
    }
    if (issue.status === "closed") {
      throw fail(409, "ISSUE_CLOSED", "This request is closed. Report a new problem if you still need help.");
    }
    const message = await client.query(
      `INSERT INTO order_issue_messages (issue_id, order_id, author_user_id, author_role, kind, body, client_token)
       VALUES ($1, $2, $3, 'customer', 'message', $4, $5) RETURNING id`,
      [issueId, orderId, user.id, text.value, token.value]
    );
    await saveAttachments(client, { issueId, messageId: Number(message.rows[0].id), orderId, userId: user.id, files: files.value });

    if (REPLY_REOPENS_FROM.includes(issue.status)) {
      await client.query(
        `UPDATE order_issues
            SET status = 'in_review', resolved_at = NULL, resolved_by = NULL,
                last_activity_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [issueId]
      );
      await client.query(
        `INSERT INTO order_issue_messages (issue_id, order_id, author_role, kind, body)
         VALUES ($1, $2, 'system', 'event', $3)`,
        [issueId, orderId, `Status changed to ${STATUS_LABELS.in_review}.`]
      );
    } else {
      await client.query("UPDATE order_issues SET last_activity_at = CURRENT_TIMESTAMP WHERE id = $1", [issueId]);
    }
    return { issue: await customerDetail(client, issueId, orderId), duplicate: false };
  });
}

async function customerAttachment(orderId, issueId, attachmentId, user) {
  await ownedOrder(db, orderId, user);
  const r = await db.query(
    `SELECT a.mime_type, a.content FROM order_issue_attachments a
      WHERE a.id = $1 AND a.issue_id = $2 AND a.order_id = $3`,
    [attachmentId, issueId, orderId]
  );
  if (!r.rows[0]) throw fail(404, "ATTACHMENT_NOT_FOUND", "Image not found.");
  return { mimeType: r.rows[0].mime_type, content: r.rows[0].content };
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

function staffFilters(query) {
  const q = bodyOf(query);
  const errors = [];
  const out = {};
  if (q.status !== undefined && q.status !== "") {
    if (SUPPORT_STATUSES.includes(q.status)) out.status = q.status;
    else errors.push({ field: "status", message: "Choose a status from the list." });
  }
  if (q.category !== undefined && q.category !== "") {
    if (SUPPORT_CATEGORIES.includes(q.category)) out.category = q.category;
    else errors.push({ field: "category", message: "Choose a reason from the list." });
  }
  if (q.orderId !== undefined && q.orderId !== "") {
    const n = Number(q.orderId);
    if (Number.isInteger(n) && n > 0) out.orderId = n;
    else errors.push({ field: "orderId", message: "Enter a valid order id." });
  }
  for (const key of ["from", "to"]) {
    if (q[key] !== undefined && q[key] !== "") {
      const value = typeof q[key] === "string" ? q[key].trim() : "";
      const d = DATE_PATTERN.test(value) ? new Date(`${value}T00:00:00Z`) : null;
      if (d && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value) out[key] = value;
      else errors.push({ field: key, message: "Use a date in the format YYYY-MM-DD." });
    }
  }
  if (q.assigned !== undefined && q.assigned !== "") {
    if (q.assigned === "unassigned") out.assigned = "unassigned";
    else {
      const n = Number(q.assigned);
      if (Number.isInteger(n) && n > 0) out.assigned = n;
      else errors.push({ field: "assigned", message: "Choose a staff member or unassigned." });
    }
  }
  if (errors.length) throw validationError(errors);
  return out;
}

async function adminListIssues(query) {
  const f = staffFilters(query);
  const params = [];
  const where = [];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (f.status) add("i.status = ?", f.status);
  if (f.category) add("i.category = ?", f.category);
  if (f.orderId) add("i.order_id = ?", f.orderId);
  if (f.from) add("i.created_at >= ?::date", f.from);
  if (f.to) add("i.created_at < (?::date + INTERVAL '1 day')", f.to);
  if (f.assigned === "unassigned") where.push("i.assigned_to IS NULL");
  else if (f.assigned) add("i.assigned_to = ?", f.assigned);
  const r = await db.query(
    `${ISSUE_BASE} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY i.last_activity_at DESC, i.id DESC
     LIMIT 201`,
    params
  );
  return {
    issues: r.rows.slice(0, 200).map(formatStaffSummary),
    truncated: r.rows.length > 200,
  };
}

async function staffThread(runner, issueId) {
  const base = `/api/admin/issues/${issueId}`;
  const attachments = await attachmentsByMessage(runner, issueId, base);
  const r = await runner.query(
    `SELECT m.id, m.author_role, m.kind, m.body, ${TS("m.created_at")} AS created_at,
            u.first_name, u.last_name
       FROM order_issue_messages m
       LEFT JOIN users u ON u.id = m.author_user_id
      WHERE m.issue_id = $1
      ORDER BY m.created_at, m.id`,
    [issueId]
  );
  return r.rows.map((row) => ({
    id: Number(row.id),
    kind: row.kind,
    authorRole: row.author_role,
    authorName:
      row.author_role === "customer" ? "Customer" : row.author_role === "system" ? "Rabbora Living" : staffName(row.first_name, row.last_name),
    body: row.body,
    internal: row.kind === "internal_note",
    createdAt: row.created_at,
    attachments: attachments.get(String(row.id)) || [],
  }));
}

async function staffHistory(runner, issueId) {
  const r = await runner.query(
    `SELECT a.action, a.details, ${TS("a.created_at")} AS created_at, u.first_name, u.last_name
       FROM admin_activity_log a
       LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.entity_type = 'order_issue' AND a.entity_id = $1
      ORDER BY a.created_at, a.id`,
    [issueId]
  );
  return r.rows.map((row) => ({
    action: row.action,
    actorName: staffName(row.first_name, row.last_name),
    details: row.details || {},
    createdAt: row.created_at,
  }));
}

async function adminGetIssue(issueId, runner = db) {
  const r = await runner.query(`${ISSUE_BASE} WHERE i.id = $1`, [issueId]);
  if (!r.rows[0]) throw fail(404, "ISSUE_NOT_FOUND", "Issue not found.");
  return {
    ...formatStaffSummary(r.rows[0]),
    messages: await staffThread(runner, issueId),
    history: await staffHistory(runner, issueId),
  };
}

async function lockIssueForStaff(client, issueId) {
  const r = await client.query(
    `SELECT i.id, i.order_id, i.status, o.order_number, o.user_id AS customer_id
       FROM order_issues i JOIN orders o ON o.id = i.order_id
      WHERE i.id = $1 FOR UPDATE OF i`,
    [issueId]
  );
  if (!r.rows[0]) throw fail(404, "ISSUE_NOT_FOUND", "Issue not found.");
  return r.rows[0];
}

function notifyText(orderNumber) {
  return `about your request for order ${orderNumber}`;
}

async function adminReply(issueId, admin, body) {
  const b = bodyOf(body);
  const errors = [];
  const text = cleanText(b.message, "message", "Message", 2000, true);
  if (text.error) errors.push(text.error);
  const token = clientTokenFrom(b.clientToken);
  if (token.error) errors.push(token.error);
  const files = attachmentsFrom(b.attachments);
  if (files.error) errors.push(files.error);
  if (errors.length) throw validationError(errors);

  const sent = await withTransaction(async (client) => {
    const issue = await lockIssueForStaff(client, issueId);
    if (token.value) {
      const dup = await client.query(
        "SELECT id FROM order_issue_messages WHERE issue_id = $1 AND client_token = $2",
        [issueId, token.value]
      );
      if (dup.rows[0]) return { duplicate: true, messageId: Number(dup.rows[0].id), issue };
    }
    if (issue.status === "closed") throw fail(409, "ISSUE_CLOSED", "Reopen this request before replying.");
    const message = await client.query(
      `INSERT INTO order_issue_messages (issue_id, order_id, author_user_id, author_role, kind, body, client_token)
       VALUES ($1, $2, $3, 'admin', 'message', $4, $5) RETURNING id`,
      [issueId, issue.order_id, admin.id, text.value, token.value]
    );
    const messageId = Number(message.rows[0].id);
    await saveAttachments(client, { issueId, messageId, orderId: issue.order_id, userId: admin.id, files: files.value });
    await client.query("UPDATE order_issues SET last_activity_at = CURRENT_TIMESTAMP WHERE id = $1", [issueId]);
    await recordAdminAction(client, {
      actorId: admin.id,
      action: "issue.reply",
      entityType: "order_issue",
      entityId: issueId,
      orderId: issue.order_id,
      details: { messageId, attachments: files.value.length },
    });
    return { duplicate: false, messageId, issue };
  });

  if (!sent.duplicate && sent.issue.customer_id) {
    await notifyCustomer({
      userId: sent.issue.customer_id,
      orderId: sent.issue.order_id,
      category: "support_ticket",
      title: "New reply on your request",
      body: `Rabbora Living has replied ${notifyText(sent.issue.order_number)}. Sign in to read the reply.`,
      linkPath: `/order-requests.html?order=${sent.issue.order_id}`,
      dedupeKey: `support:${issueId}:message:${sent.messageId}`,
    });
  }
  return adminGetIssue(issueId);
}

async function adminNote(issueId, admin, body) {
  const b = bodyOf(body);
  const text = cleanText(b.note, "note", "Note", 2000, true);
  if (text.error) throw validationError([text.error]);

  await withTransaction(async (client) => {
    const issue = await lockIssueForStaff(client, issueId);
    const note = await client.query(
      `INSERT INTO order_issue_messages (issue_id, order_id, author_user_id, author_role, kind, body)
       VALUES ($1, $2, $3, 'admin', 'internal_note', $4) RETURNING id`,
      [issueId, issue.order_id, admin.id, text.value]
    );
    await recordAdminAction(client, {
      actorId: admin.id,
      action: "issue.note",
      entityType: "order_issue",
      entityId: issueId,
      orderId: issue.order_id,
      details: { noteId: Number(note.rows[0].id) },
    });
  });
  return adminGetIssue(issueId);
}

async function assertStaffMember(client, userId) {
  const r = await client.query("SELECT id, role FROM users WHERE id = $1 AND is_active = TRUE", [userId]);
  if (!r.rows[0] || r.rows[0].role !== "admin") {
    throw validationError([{ field: "assignedTo", message: "Choose a staff member from the list." }]);
  }
}

async function adminUpdateIssue(issueId, admin, body) {
  const b = bodyOf(body);
  const errors = [];
  const hasStatus = b.status !== undefined;
  if (hasStatus && !SUPPORT_STATUSES.includes(b.status)) errors.push({ field: "status", message: "Choose a status from the list." });
  let resolution = { value: undefined, error: null };
  if (b.adminResolution !== undefined) {
    resolution = cleanText(b.adminResolution, "adminResolution", "Resolution", 2000);
    if (resolution.error) errors.push(resolution.error);
  }
  let assignee = { value: undefined, error: null };
  if (b.assignedTo !== undefined) {
    if (b.assignedTo === null) assignee = { value: null, error: null };
    else {
      const n = Number(b.assignedTo);
      if (Number.isInteger(n) && n > 0) assignee = { value: n, error: null };
      else assignee = { value: undefined, error: { field: "assignedTo", message: "Choose a staff member from the list." } };
    }
    if (assignee.error) errors.push(assignee.error);
  }
  if (!hasStatus && b.adminResolution === undefined && b.assignedTo === undefined) {
    errors.push({ field: "status", message: "Choose a status, a resolution or an assignee." });
  }
  if (errors.length) throw validationError(errors);

  const changed = await withTransaction(async (client) => {
    const issue = await lockIssueForStaff(client, issueId);
    const from = issue.status;
    const to = hasStatus ? b.status : from;
    if (to !== from && !(SUPPORT_TRANSITIONS[from] || []).includes(to)) {
      throw fail(409, "ISSUE_TRANSITION_NOT_ALLOWED", `A request that is ${STATUS_LABELS[from]} cannot be changed to ${STATUS_LABELS[to]}.`);
    }
    if (assignee.value) await assertStaffMember(client, assignee.value);

    const current = await client.query("SELECT assigned_to, admin_resolution FROM order_issues WHERE id = $1", [issueId]);
    const assignedTo = assignee.value === undefined ? current.rows[0].assigned_to : assignee.value;
    const resolutionText = resolution.value === undefined ? current.rows[0].admin_resolution : resolution.value || null;

    await client.query(
      `UPDATE order_issues
          SET status = $2::varchar,
              admin_resolution = $3::varchar,
              assigned_to = $4::integer,
              resolved_at = CASE WHEN $2::varchar IN ('resolved', 'closed') THEN COALESCE(resolved_at, CURRENT_TIMESTAMP) ELSE NULL END,
              resolved_by = CASE WHEN $2::varchar IN ('resolved', 'closed') THEN $5::integer ELSE NULL END,
              last_activity_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [issueId, to, resolutionText, assignedTo, admin.id]
    );

    let eventId = null;
    if (to !== from) {
      const event = await client.query(
        `INSERT INTO order_issue_messages (issue_id, order_id, author_user_id, author_role, kind, body)
         VALUES ($1, $2, $3, 'admin', 'event', $4) RETURNING id`,
        [issueId, issue.order_id, admin.id, `Status changed to ${STATUS_LABELS[to]}.`]
      );
      eventId = Number(event.rows[0].id);
      await recordAdminAction(client, {
        actorId: admin.id,
        action: "issue.status",
        entityType: "order_issue",
        entityId: issueId,
        orderId: issue.order_id,
        details: { from, to },
      });
    }
    if (resolution.value !== undefined) {
      await recordAdminAction(client, {
        actorId: admin.id,
        action: "issue.resolution",
        entityType: "order_issue",
        entityId: issueId,
        orderId: issue.order_id,
        details: { hasText: Boolean(resolutionText) },
      });
    }
    if (assignee.value !== undefined) {
      await recordAdminAction(client, {
        actorId: admin.id,
        action: "issue.assign",
        entityType: "order_issue",
        entityId: issueId,
        orderId: issue.order_id,
        details: { assignedTo: assignedTo === null ? "none" : String(assignedTo) },
      });
    }
    return { from, to, eventId, issue };
  });

  if (changed.to !== changed.from && changed.issue.customer_id && ["awaiting_customer", "resolved", "closed"].includes(changed.to)) {
    const copy = {
      awaiting_customer: ["We need a little more information", "Please reply to your request so we can continue."],
      resolved: ["Your request has been resolved", "You can reply if the problem continues."],
      closed: ["Your request has been closed", "Report a new problem if you still need help."],
    }[changed.to];
    await notifyCustomer({
      userId: changed.issue.customer_id,
      orderId: changed.issue.order_id,
      category: "support_ticket",
      title: copy[0],
      body: `${copy[1]} This is about your request for order ${changed.issue.order_number}.`,
      linkPath: `/order-requests.html?order=${changed.issue.order_id}`,
      dedupeKey: `support:${issueId}:event:${changed.eventId}`,
    });
  }
  return adminGetIssue(issueId);
}

async function adminAttachment(issueId, attachmentId) {
  const r = await db.query(
    "SELECT mime_type, content FROM order_issue_attachments WHERE id = $1 AND issue_id = $2",
    [attachmentId, issueId]
  );
  if (!r.rows[0]) throw fail(404, "ATTACHMENT_NOT_FOUND", "Image not found.");
  return { mimeType: r.rows[0].mime_type, content: r.rows[0].content };
}

async function staffMembers() {
  const r = await db.query(
    "SELECT id, first_name, last_name FROM users WHERE role = 'admin' AND is_active = TRUE ORDER BY first_name, last_name, id"
  );
  return r.rows.map((row) => ({ id: Number(row.id), name: staffName(row.first_name, row.last_name) }));
}

module.exports = {
  // customer
  listIssues,
  getIssue,
  reportIssue,
  customerReply,
  customerAttachment,
  // staff
  adminListIssues,
  adminGetIssue,
  adminReply,
  adminNote,
  adminUpdateIssue,
  adminAttachment,
  staffMembers,
  // pure helpers (tested directly)
  CATEGORY_LABELS,
  SUPPORT_CATEGORIES,
  STATUS_LABELS,
  SUPPORT_STATUSES,
  SUPPORT_TRANSITIONS,
  REPLY_REOPENS_FROM,
  MAX_ATTACHMENTS,
  clientTokenFrom,
  attachmentsFrom,
  staffFilters,
};