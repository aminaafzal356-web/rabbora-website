// Shared fixtures for the order tests: shoppers, beds with size variants and
// stock, baskets, and a clean-up that removes exactly what a test created.
// Used only against the local test database (see each test file's guard).

const db = require("../../config/db");
const lineKey = require("../../utils/lineKey");

const TAG = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

const ADDRESS = {
  fullName: "Test Shopper",
  addressLine1: "1 Test Street",
  city: "London",
  postcode: "SW1A 1AA",
  country: "United Kingdom",
};

function newTracker() {
  return { users: [], products: [], orders: [] };
}

async function makeShopper(tracker) {
  const email = `shop-${TAG}-${tracker.users.length}@example.test`;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', 'Shopper', $1, '+447700900123', $2, 'customer') RETURNING id`,
    [email, "x".repeat(60)]
  );
  const id = Number(r.rows[0].id);
  tracker.users.push(id);
  return { id, email, firstName: "Test", lastName: "Shopper", phone: "+447700900123" };
}

// A bed with size variants. Each size has its own stock row (inventory_items).
async function makeBed(tracker, { name, slug, sizes }) {
  const p = await db.query(
    `INSERT INTO products (name, slug, price, is_active) VALUES ($1, $2, $3, TRUE) RETURNING id`,
    [name, `${slug}-${TAG}`, sizes[0].price]
  );
  const productId = Number(p.rows[0].id);
  tracker.products.push(productId);
  const variants = [];
  for (const s of sizes) {
    const v = await db.query(
      `INSERT INTO product_variants (product_id, option_type, option_value, option_label, price, stock_quantity, sort_order, is_active)
       VALUES ($1, 'size', $2, $3, $4, $5, 0, TRUE) RETURNING id`,
      [productId, s.value, s.label, s.price, s.stock]
    );
    const variantId = Number(v.rows[0].id);
    await db.query(
      `INSERT INTO inventory_items (product_id, product_variant_id, sku, stock_quantity, is_active)
       VALUES ($1, $2, $3, $4, TRUE)`,
      [productId, variantId, `SKU-${TAG}-${slug}-${s.value}`.slice(0, 60), s.stock]
    );
    variants.push({ id: variantId, value: s.value, label: s.label, price: s.price });
  }
  return { productId, name, slug, variants };
}

// Adds one line to the shopper's basket. The line key must equal the frontend
// product id (the cart_items_line_key_matches_product rule).
async function addToBasket(bed, user, variant, quantity = 1, unitPrice = variant.price) {
  const cart = await db.query(
    `INSERT INTO carts (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO UPDATE SET updated_at = CURRENT_TIMESTAMP
     RETURNING id`,
    [user.id]
  );
  const frontendId = `${bed.slug}-page`;
  const options = { size: variant.value, fabric: "Linen" };
  // The line key is built exactly as the site builds it, so the basket
  // matches the order lines when they are cleared after payment.
  await db.query(
    `INSERT INTO cart_items (cart_id, product_id, product_variant_id, frontend_product_id, line_key,
                             options, unit_price, name, quantity, image)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, '/images/test.jpg')`,
    [
      cart.rows[0].id,
      bed.productId,
      variant.id,
      frontendId,
      lineKey.build(frontendId, options),
      JSON.stringify(options),
      unitPrice,
      bed.name,
      quantity,
    ]
  );
  return cart.rows[0].id;
}

async function stockOf(variantId) {
  const r = await db.query("SELECT stock_quantity FROM inventory_items WHERE product_variant_id = $1", [variantId]);
  return r.rows[0].stock_quantity;
}

async function cartLineCount(userId) {
  const r = await db.query(
    "SELECT COUNT(*)::int AS n FROM cart_items ci JOIN carts c ON c.id = ci.cart_id WHERE c.user_id = $1",
    [userId]
  );
  return r.rows[0].n;
}

async function ordersFor(userId) {
  const r = await db.query(
    `SELECT id, order_number, status, payment_status, awaiting_payment, subtotal, shipping, total,
            stripe_payment_intent_id
       FROM orders WHERE user_id = $1 ORDER BY id`,
    [userId]
  );
  return r.rows;
}

async function confirmationFor(orderId) {
  const r = await db.query(
    `SELECT id, status, payment_status_at_send, attempts, last_error
       FROM order_emails WHERE order_id = $1 AND email_type = 'order_confirmation'`,
    [orderId]
  );
  return r.rows[0];
}

// Removes everything the tracker recorded, children first.
async function cleanup(tracker) {
  for (const orderId of tracker.orders) {
    await db.query(
      "DELETE FROM email_attempts WHERE order_email_id IN (SELECT id FROM order_emails WHERE order_id = $1)",
      [orderId]
    );
    await db.query("DELETE FROM order_emails WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_tracking_notifications WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_tracking_events WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
  }
  for (const userId of tracker.users) {
    await db.query("DELETE FROM carts WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM users WHERE id = $1", [userId]);
  }
  for (const productId of tracker.products) {
    await db.query("DELETE FROM cart_items WHERE product_id = $1", [productId]);
    await db.query("DELETE FROM inventory_items WHERE product_id = $1", [productId]);
    await db.query("DELETE FROM product_variants WHERE product_id = $1", [productId]);
    await db.query("DELETE FROM products WHERE id = $1", [productId]);
  }
}

module.exports = {
  ADDRESS, newTracker, makeShopper, makeBed, addToBasket,
  stockOf, cartLineCount, ordersFor, confirmationFor, cleanup,
};