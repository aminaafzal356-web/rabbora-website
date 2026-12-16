// Rabbora Living — proof of delivery (Phase 2, feature 2).
//
// A delivered parcel can have a delivery photo and a customer signature image.
// Storage: PostgreSQL table order_proofs (database/order_proof_of_delivery.sql).
// The bytes never go into the website folder and are never served without a
// login check. Only real image files are accepted, checked by their first bytes
// (not by the file name or the type the browser claims).

const db = require("../config/db");
const { AppError, validationError } = require("../utils/AppError");
const { withTransaction } = require("../utils/transaction");
const { ownedOrder, parcelByNumber } = require("./customerRequestsService");

const MAX_BYTES = 2 * 1024 * 1024;
const KINDS = Object.freeze(["photo", "signature"]);
const ALLOWED_TYPES = Object.freeze(["image/jpeg", "image/png", "image/webp"]);
// Base64 of a 2 MB file is about 2.8 MB of text. Checked before decoding.
const MAX_BASE64_CHARS = Math.ceil((MAX_BYTES * 4) / 3) + 16;
const DATA_URL_PATTERN = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/;

// Recognises JPEG, PNG and WebP by their opening bytes. Anything else is null
// (this rejects SVG, HTML, GIF, PDF and any renamed file).
function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

function fail(field, message) {
  return validationError([{ field, message }]);
}

// Turns "data:image/jpeg;base64,..." into { mimeType, buffer }. Throws a
// VALIDATION_ERROR with a clear message for anything wrong.
function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== "string" || dataUrl.length > MAX_BASE64_CHARS + 64) {
    throw fail("dataUrl", "The file is too large. Use an image of 2 MB or less.");
  }
  const match = DATA_URL_PATTERN.exec(dataUrl);
  if (!match) throw fail("dataUrl", "Send the image as a JPEG, PNG or WebP file.");
  const declared = match[1];
  if (!ALLOWED_TYPES.includes(declared)) throw fail("dataUrl", "Only JPEG, PNG or WebP images are accepted.");
  const payload = match[2];
  if (payload.length % 4 !== 0) throw fail("dataUrl", "The image data is damaged. Please choose the file again.");
  const buffer = Buffer.from(payload, "base64");
  if (buffer.length === 0) throw fail("dataUrl", "The image is empty.");
  if (buffer.length > MAX_BYTES) throw fail("dataUrl", "The file is too large. Use an image of 2 MB or less.");
  const actual = detectImageType(buffer);
  if (!actual) throw fail("dataUrl", "That file is not a JPEG, PNG or WebP image.");
  if (actual !== declared) throw fail("dataUrl", "The file type does not match its contents.");
  return { mimeType: actual, buffer };
}

function checkKind(kind) {
  if (!KINDS.includes(kind)) throw fail("kind", "Choose photo or signature.");
  return kind;
}

const META_SELECT = `
  SELECT s.parcel_number, p.kind, p.mime_type, p.byte_size,
         to_char(p.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
         to_char(p.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at
    FROM order_proofs p
    JOIN order_shipments s ON s.id = p.shipment_id`;

function formatMeta(row) {
  return {
    parcelNumber: Number(row.parcel_number),
    kind: row.kind,
    mimeType: row.mime_type,
    byteSize: Number(row.byte_size),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Staff upload (or replace). The parcel must be delivered. Returns metadata only.
async function uploadProof(orderId, parcelNumber, kind, dataUrl, admin) {
  checkKind(kind);
  const { mimeType, buffer } = parseDataUrl(dataUrl);
  return withTransaction(async (client) => {
    const order = await ownedOrder(client, orderId, admin, { lock: true });
    const parcel = await parcelByNumber(client, order.id, parcelNumber, { lock: true });
    if (!parcel) throw new AppError(404, "PARCEL_NOT_FOUND", "Parcel not found.");
    if (parcel.tracking_status !== "delivered") {
      throw new AppError(409, "PARCEL_NOT_DELIVERED", "Proof can be added once the parcel is marked as delivered.");
    }
    await client.query(
      `INSERT INTO order_proofs (order_id, shipment_id, kind, mime_type, byte_size, content, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (shipment_id, kind) DO UPDATE
         SET mime_type = EXCLUDED.mime_type,
             byte_size = EXCLUDED.byte_size,
             content = EXCLUDED.content,
             uploaded_by = EXCLUDED.uploaded_by,
             updated_at = CURRENT_TIMESTAMP`,
      [order.id, parcel.id, kind, mimeType, buffer.length, buffer, admin.id]
    );
    const r = await client.query(`${META_SELECT} WHERE p.shipment_id = $1 AND p.kind = $2`, [parcel.id, kind]);
    return formatMeta(r.rows[0]);
  });
}

// Metadata for every proof on an order (no image bytes). Owner or staff only.
async function listProofs(orderId, user) {
  await ownedOrder(db, orderId, user);
  const r = await db.query(`${META_SELECT} WHERE p.order_id = $1 ORDER BY s.parcel_number, p.kind`, [orderId]);
  return r.rows.map(formatMeta);
}

// One image for the owner or staff. The response is built by the controller.
async function getProofImage(orderId, parcelNumber, kind, user) {
  checkKind(kind);
  await ownedOrder(db, orderId, user);
  const r = await db.query(
    `SELECT p.mime_type, p.content
       FROM order_proofs p
       JOIN order_shipments s ON s.id = p.shipment_id
      WHERE p.order_id = $1 AND s.parcel_number = $2 AND p.kind = $3`,
    [orderId, parcelNumber, kind]
  );
  const row = r.rows[0];
  if (!row) throw new AppError(404, "PROOF_NOT_FOUND", "No proof of delivery has been added for this.");
  return { mimeType: row.mime_type, buffer: row.content };
}

module.exports = {
  uploadProof,
  listProofs,
  getProofImage,
  detectImageType,
  parseDataUrl,
  MAX_BYTES,
  KINDS,
  ALLOWED_TYPES,
};