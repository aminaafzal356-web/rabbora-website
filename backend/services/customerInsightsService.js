// Rabbora Living — customer purchase history, repeat purchase, retention and
// segmentation (admin only). Read-only: this module sends nothing.
//
// Definitions (also shown on the page):
//   Customer: a registered account with at least one PAID order that was not
//             cancelled or refunded. Guest orders are not counted as customers.
//   Lifetime value (LTV): total of those paid orders, VAT-inclusive, before refunds
//             (refunded orders are excluded). Based on paid orders only.
//   Repeat customer: two or more of those orders.
//   Retention (90 days): of customers whose FIRST paid order fell in the chosen
//             date range and is at least 90 days old, the share who placed a
//             second paid order within 90 days of their first. Newer cohorts are
//             counted as "too recent", never as not retained.
//   Marketing consent: an ACTIVE newsletter subscription with the same email.
//             Consent only ever decides who appears in a marketing-eligible list.
//             Order and delivery messages are transactional and are not affected.
//   Segments overlap: one customer can be in several (for example new and high value).

const db = require("../config/db");
const { badRequest, notFound } = require("../utils/AppError");

const SEGMENTS = ["all", "new", "repeat", "dormant", "high_value"];
const RETENTION_DAYS = 90;

// One row per customer with consent flag. Built once, reused by each query.
const CUSTOMERS_CTE = `
  WITH paid AS (
    SELECT o.id, o.user_id, o.total, o.created_at
      FROM orders o
     WHERE o.user_id IS NOT NULL
       AND o.payment_status = 'paid'
       AND o.status NOT IN ('cancelled', 'refunded')
  ),
  per AS (
    SELECT p.user_id,
           COUNT(*)::int AS orders,
           SUM(p.total) AS ltv,
           MIN(p.created_at) AS first_at,
           MAX(p.created_at) AS last_at
      FROM paid p
     GROUP BY p.user_id
  ),
  cust AS (
    SELECT per.*, u.first_name, u.last_name, u.email,
           (ns.id IS NOT NULL) AS consented
      FROM per
      JOIN users u ON u.id = per.user_id AND u.role = 'customer'
      LEFT JOIN newsletter_subscribers ns
             ON lower(ns.email) = lower(u.email) AND ns.status = 'active'
  )`;

const money = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 100) / 100);
const num = (v) => (v === null || v === undefined ? 0 : Number(v));

// ---------------------------------------------------------------
// Summary: repeat purchase, LTV and retention
// ---------------------------------------------------------------
async function summary({ from, to }) {
  const totals = await db.query(
    `${CUSTOMERS_CTE}
     SELECT COUNT(*)::int AS customers,
            COUNT(*) FILTER (WHERE orders >= 2)::int AS repeat_customers,
            COUNT(*) FILTER (WHERE consented)::int AS consented,
            COALESCE(SUM(orders), 0)::int AS orders_total,
            ROUND(AVG(ltv), 2) AS avg_ltv,
            ROUND(AVG(EXTRACT(EPOCH FROM (last_at - first_at)) / 86400.0 / (orders - 1))
                  FILTER (WHERE orders >= 2), 1) AS avg_days_between
       FROM cust`
  );
  const cohort = await db.query(
    `${CUSTOMERS_CTE}
     SELECT COUNT(*)::int AS cohort,
            COUNT(*) FILTER (WHERE first_at <= CURRENT_TIMESTAMP - make_interval(days => $3::int))::int AS eligible,
            COUNT(*) FILTER (
              WHERE first_at <= CURRENT_TIMESTAMP - make_interval(days => $3::int)
                AND EXISTS (
                  SELECT 1 FROM paid p2
                   WHERE p2.user_id = cust.user_id
                     AND p2.created_at > cust.first_at
                     AND p2.created_at <= cust.first_at + make_interval(days => $3::int)
                ))::int AS retained
       FROM cust
      WHERE first_at::date BETWEEN $1::date AND $2::date`,
    [from, to, RETENTION_DAYS]
  );
  const t = totals.rows[0];
  const c = cohort.rows[0];
  const customers = num(t.customers);
  const eligible = num(c.eligible);
  return {
    from,
    to,
    customers,
    repeatCustomers: num(t.repeat_customers),
    repeatRatePct: customers ? Math.round((num(t.repeat_customers) / customers) * 1000) / 10 : null,
    averageOrdersPerCustomer: customers ? Math.round((num(t.orders_total) / customers) * 10) / 10 : null,
    averageLifetimeValue: money(t.avg_ltv),
    averageDaysBetweenOrders: t.avg_days_between === null ? null : Number(t.avg_days_between),
    marketingConsented: num(t.consented),
    retention: {
      days: RETENTION_DAYS,
      cohort: num(c.cohort),
      eligible,
      tooRecent: num(c.cohort) - eligible,
      retained: num(c.retained),
      retainedPct: eligible ? Math.round((num(c.retained) / eligible) * 1000) / 10 : null,
    },
    definitions: {
      customer: "A registered account with at least one paid order that was not cancelled or refunded.",
      ltv: "Total of those paid orders (VAT-inclusive), refunded orders excluded. Paid orders only.",
      retention: `Customers whose first paid order is at least ${RETENTION_DAYS} days old and who ordered again within ${RETENTION_DAYS} days.`,
    },
  };
}

// ---------------------------------------------------------------
// Segments: counts per segment, with marketing-consent counts
// ---------------------------------------------------------------
async function segments({ dormantDays, highValue }) {
  const { rows } = await db.query(
    `${CUSTOMERS_CTE}
     SELECT COUNT(*)::int AS all_n,
            COUNT(*) FILTER (WHERE consented)::int AS all_c,
            COUNT(*) FILTER (WHERE orders = 1)::int AS new_n,
            COUNT(*) FILTER (WHERE orders = 1 AND consented)::int AS new_c,
            COUNT(*) FILTER (WHERE orders >= 2)::int AS repeat_n,
            COUNT(*) FILTER (WHERE orders >= 2 AND consented)::int AS repeat_c,
            COUNT(*) FILTER (WHERE last_at < CURRENT_TIMESTAMP - make_interval(days => $1::int))::int AS dormant_n,
            COUNT(*) FILTER (WHERE last_at < CURRENT_TIMESTAMP - make_interval(days => $1::int) AND consented)::int AS dormant_c,
            COUNT(*) FILTER (WHERE ltv >= $2::numeric)::int AS high_value_n,
            COUNT(*) FILTER (WHERE ltv >= $2::numeric AND consented)::int AS high_value_c
       FROM cust`,
    [dormantDays, highValue]
  );
  const r = rows[0];
  const labels = {
    all: ["All customers", "Every customer with a paid order."],
    new: ["New", "One paid order so far."],
    repeat: ["Repeat", "Two or more paid orders."],
    dormant: ["Dormant", `No paid order in the last ${dormantDays} days.`],
    high_value: ["High value", `Lifetime value of £${highValue} or more.`],
  };
  return SEGMENTS.map((key) => ({
    key,
    label: labels[key][0],
    description: labels[key][1],
    customers: num(r[key + "_n"]),
    marketingConsented: num(r[key + "_c"]),
  }));
}

// ---------------------------------------------------------------
// Customer list for one segment (admin). Optional: only marketing-consented.
// ---------------------------------------------------------------
async function customerList({ segment, consentedOnly, dormantDays, highValue, limit, offset }) {
  if (!SEGMENTS.includes(segment)) throw badRequest("Choose a segment: " + SEGMENTS.join(", ") + ".");
  const { rows } = await db.query(
    `${CUSTOMERS_CTE}
     SELECT user_id, first_name, last_name, email, orders, ltv, first_at, last_at, consented,
            COUNT(*) OVER() AS total
       FROM cust
      WHERE ($1::text = 'all'
          OR ($1::text = 'new' AND orders = 1)
          OR ($1::text = 'repeat' AND orders >= 2)
          OR ($1::text = 'dormant' AND last_at < CURRENT_TIMESTAMP - make_interval(days => $2::int))
          OR ($1::text = 'high_value' AND ltv >= $3::numeric))
        AND (NOT $4::boolean OR consented)
      ORDER BY last_at DESC, user_id DESC
      LIMIT $5 OFFSET $6`,
    [segment, dormantDays, highValue, Boolean(consentedOnly),
      Math.min(Math.max(Number(limit) || 25, 1), 100), Math.max(Number(offset) || 0, 0)]
  );
  return {
    segment,
    total: rows[0] ? num(rows[0].total) : 0,
    customers: rows.map((r) => ({
      userId: Number(r.user_id),
      name: [r.first_name, r.last_name].filter(Boolean).join(" ") || "Customer",
      email: r.email,
      orders: r.orders,
      lifetimeValue: money(r.ltv),
      firstOrderAt: r.first_at,
      lastOrderAt: r.last_at,
      marketingConsent: r.consented,
    })),
  };
}

// ---------------------------------------------------------------
// One customer's purchase history (admin). Never includes cost or margin.
// ---------------------------------------------------------------
async function purchaseHistory(userId) {
  const user = await db.query(
    `SELECT id, first_name, last_name, email FROM users WHERE id = $1 AND role = 'customer'`,
    [userId]
  );
  if (!user.rows[0]) throw notFound("That customer does not exist.");
  const orders = await db.query(
    `SELECT id, order_number, status, payment_status, subtotal, shipping, total, created_at
       FROM orders WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100`,
    [userId]
  );
  const ids = orders.rows.map((o) => o.id);
  const items = ids.length
    ? await db.query(
        `SELECT order_id, product_name, selected_size, quantity, total_price
           FROM order_items WHERE order_id = ANY($1::int[]) ORDER BY id`,
        [ids]
      )
    : { rows: [] };
  const byOrder = new Map();
  for (const it of items.rows) {
    if (!byOrder.has(it.order_id)) byOrder.set(it.order_id, []);
    byOrder.get(it.order_id).push({
      name: it.product_name,
      size: it.selected_size || null,
      quantity: it.quantity,
      total: money(it.total_price),
    });
  }
  const paid = orders.rows.filter((o) => o.payment_status === "paid" && !["cancelled", "refunded"].includes(o.status));
  const u = user.rows[0];
  return {
    customer: {
      userId: Number(u.id),
      name: [u.first_name, u.last_name].filter(Boolean).join(" ") || "Customer",
      email: u.email,
    },
    lifetimeValue: money(paid.reduce((s, o) => s + Number(o.total), 0)),
    paidOrders: paid.length,
    orders: orders.rows.map((o) => ({
      id: Number(o.id),
      orderNumber: o.order_number,
      placedAt: o.created_at,
      status: o.status,
      paymentStatus: o.payment_status,
      total: money(o.total),
      items: byOrder.get(o.id) || [],
    })),
  };
}

module.exports = { SEGMENTS, RETENTION_DAYS, summary, segments, customerList, purchaseHistory };