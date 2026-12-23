// Rabbora Living — sales, profit and inventory reports (admin only).
//
// Every number here is either read from a recorded value or computed from one.
// Costs are only the unit cost recorded when stock was received (purchase
// orders) and copied onto each order line when it was placed. Where a cost was
// never recorded the line is counted as incomplete and is never estimated.
//
// Money is summed in pence inside SQL (ROUND(SUM(x)*100)) to avoid float drift,
// then converted to pounds for the response.

const db = require("../config/db");
const { fromPence } = require("../utils/pricing");

const PERIODS = { day: "day", week: "week", month: "month", year: "year" };

const METHODOLOGY = [
  "Dates: an order belongs to the day its created_at timestamp falls on, as stored in the database.",
  "Completed sale: payment_status = paid and status is not cancelled or refunded. Only completed sales count as revenue.",
  "Refunded orders (payment_status or status = refunded) and cancelled orders are excluded from revenue and shown separately with their value.",
  "Awaiting payment: orders not yet paid (for example, card checkout not finished). Excluded from revenue, shown separately.",
  "Revenue is VAT-inclusive, as shown to customers. No separate tax figure is recorded, so none is reported.",
  "Revenue is split into products, shipping and discounts. Discounts are recorded as 0 in this shop today.",
  "Cost of sales uses the unit cost recorded at the time the order was placed, from goods received on purchase orders.",
  "Gross profit = revenue of lines WITH a recorded cost minus their cost. Lines with no recorded cost are counted as incomplete, not estimated.",
  "Gross margin = gross profit divided by the revenue of lines with a recorded cost.",
  "Net profit is not reported: rent, wages, packaging, marketing, card fees and other operating costs are not recorded in this system.",
  "Inventory valuation = current stock quantity multiplied by the last recorded unit cost. Items with stock but no recorded cost are counted, not valued.",
  "Supplier costs = quantities actually received on purchase orders multiplied by the ordered unit cost, grouped by receipt date.",
  "Category filters apply to product and category tables. Summary and trend totals cover all categories.",
];

// Which bucket each order falls into. Used by every sales query.
const BUCKET = `CASE
  WHEN o.payment_status = 'refunded' OR o.status = 'refunded' THEN 'refunded'
  WHEN o.status = 'cancelled' THEN 'cancelled'
  WHEN o.payment_status = 'paid' THEN 'completed'
  ELSE 'awaiting_payment' END`;

const num = (v) => (v === null || v === undefined ? 0 : Number(v));
const pounds = (pence) => fromPence(num(pence));

function periodExpr(period) {
  // Only whitelisted words reach SQL. Anything else is refused by the controller.
  if (!PERIODS[period]) throw new Error("unknown period");
  return `date_trunc('${PERIODS[period]}', o.created_at)`;
}

// ---------------------------------------------------------------
// Summary: totals per bucket for a date range
// ---------------------------------------------------------------
async function salesSummary({ from, to }) {
  const { rows } = await db.query(
    `WITH scoped AS (
       SELECT o.id, ${BUCKET} AS bucket, o.subtotal, o.shipping, o.discount, o.total
         FROM orders o
        WHERE o.created_at::date BETWEEN $1::date AND $2::date
     )
     SELECT bucket,
            COUNT(*)::int AS orders,
            ROUND(SUM(subtotal) * 100)::bigint AS products_p,
            ROUND(SUM(shipping) * 100)::bigint AS shipping_p,
            ROUND(SUM(discount) * 100)::bigint AS discount_p,
            ROUND(SUM(total) * 100)::bigint    AS total_p
       FROM scoped
      GROUP BY bucket`,
    [from, to]
  );
  const by = Object.fromEntries(rows.map((r) => [r.bucket, r]));
  const c = by.completed || { orders: 0, products_p: 0, shipping_p: 0, discount_p: 0, total_p: 0 };

  const units = await db.query(
    `SELECT COALESCE(SUM(oi.quantity), 0)::int AS units
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.created_at::date BETWEEN $1::date AND $2::date
        AND o.payment_status = 'paid' AND o.status NOT IN ('cancelled', 'refunded')`,
    [from, to]
  );

  const side = (r) => ({ orders: num(r && r.orders), value: pounds(r && r.total_p) });
  return {
    from,
    to,
    sales: {
      orders: num(c.orders),
      unitsSold: units.rows[0].units,
      products: pounds(c.products_p),
      shipping: pounds(c.shipping_p),
      discounts: pounds(c.discount_p),
      revenue: pounds(c.total_p),
      averageOrderValue: num(c.orders) ? pounds(Math.round(num(c.total_p) / num(c.orders))) : null,
    },
    refunded: side(by.refunded),
    cancelled: side(by.cancelled),
    awaitingPayment: side(by.awaiting_payment),
    netProfit: {
      available: false,
      reason: "Operating costs are not recorded in this system, so net profit cannot be calculated.",
    },
  };
}

// ---------------------------------------------------------------
// Trend: revenue and gross profit by day, week, month or year
// ---------------------------------------------------------------
async function salesTrend({ from, to, period }) {
  const p = periodExpr(period);
  const orders = await db.query(
    `SELECT to_char(${p}, 'YYYY-MM-DD') AS period_start,
            COUNT(*) FILTER (WHERE ${BUCKET} = 'completed')::int AS orders,
            ROUND(SUM(o.total) FILTER (WHERE ${BUCKET} = 'completed') * 100)::bigint AS revenue_p,
            COUNT(*) FILTER (WHERE ${BUCKET} = 'refunded')::int AS refunded_orders,
            COUNT(*) FILTER (WHERE ${BUCKET} = 'cancelled')::int AS cancelled_orders
       FROM orders o
      WHERE o.created_at::date BETWEEN $1::date AND $2::date
      GROUP BY 1 ORDER BY 1`,
    [from, to]
  );
  const costs = await db.query(
    `SELECT to_char(${p}, 'YYYY-MM-DD') AS period_start,
            ROUND(SUM(oi.total_price) FILTER (WHERE oi.unit_cost_pence IS NOT NULL) * 100)::bigint AS costed_revenue_p,
            SUM(oi.quantity * oi.unit_cost_pence) FILTER (WHERE oi.unit_cost_pence IS NOT NULL)::bigint AS cost_p,
            COUNT(*) FILTER (WHERE oi.unit_cost_pence IS NULL)::int AS incomplete_lines
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.created_at::date BETWEEN $1::date AND $2::date
        AND o.payment_status = 'paid' AND o.status NOT IN ('cancelled', 'refunded')
      GROUP BY 1`,
    [from, to]
  );
  const costByPeriod = new Map(costs.rows.map((r) => [r.period_start, r]));
  return orders.rows.map((r) => {
    const k = costByPeriod.get(r.period_start) || {};
    const costedRevenue = num(k.costed_revenue_p);
    const cost = num(k.cost_p);
    return {
      periodStart: r.period_start,
      orders: num(r.orders),
      revenue: pounds(r.revenue_p),
      refundedOrders: num(r.refunded_orders),
      cancelledOrders: num(r.cancelled_orders),
      grossProfit: k.costed_revenue_p === undefined ? null : pounds(costedRevenue - cost),
      incompleteCostLines: num(k.incomplete_lines),
    };
  });
}

// ---------------------------------------------------------------
// Products and categories: units, revenue, cost, gross profit
// ---------------------------------------------------------------
function profitColumns(alias) {
  return `SUM(${alias}.quantity)::int AS units,
          ROUND(SUM(${alias}.total_price) * 100)::bigint AS revenue_p,
          ROUND(SUM(${alias}.total_price) FILTER (WHERE ${alias}.unit_cost_pence IS NOT NULL) * 100)::bigint AS costed_revenue_p,
          SUM(${alias}.quantity * ${alias}.unit_cost_pence) FILTER (WHERE ${alias}.unit_cost_pence IS NOT NULL)::bigint AS cost_p,
          COUNT(*) FILTER (WHERE ${alias}.unit_cost_pence IS NULL)::int AS incomplete_lines`;
}

function shapeProfit(r) {
  const costedRevenue = num(r.costed_revenue_p);
  const cost = num(r.cost_p);
  const hasCosts = r.costed_revenue_p !== null && r.costed_revenue_p !== undefined;
  return {
    units: num(r.units),
    revenue: pounds(r.revenue_p),
    costedRevenue: pounds(costedRevenue),
    cost: hasCosts ? pounds(cost) : null,
    grossProfit: hasCosts ? pounds(costedRevenue - cost) : null,
    grossMarginPct: hasCosts && costedRevenue > 0 ? Math.round(((costedRevenue - cost) / costedRevenue) * 1000) / 10 : null,
    incompleteCostLines: num(r.incomplete_lines),
    costComplete: num(r.incomplete_lines) === 0,
  };
}

async function productReport({ from, to, categoryId = null, sort = "revenue", limit = 50 }) {
  const order = sort === "units" ? "units DESC" : "revenue_p DESC";
  const { rows } = await db.query(
    `SELECT oi.product_id, MAX(oi.product_name) AS product_name, MAX(c.name) AS category_name,
            ${profitColumns("oi")}
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN categories c ON c.id = p.category_id
      WHERE o.created_at::date BETWEEN $1::date AND $2::date
        AND o.payment_status = 'paid' AND o.status NOT IN ('cancelled', 'refunded')
        AND ($3::int IS NULL OR p.category_id = $3::int)
      GROUP BY oi.product_id
      ORDER BY ${order}
      LIMIT $4`,
    [from, to, categoryId, Math.min(Math.max(Number(limit) || 50, 1), 200)]
  );
  const totals = await db.query(
    `SELECT ${profitColumns("oi")}
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
      WHERE o.created_at::date BETWEEN $1::date AND $2::date
        AND o.payment_status = 'paid' AND o.status NOT IN ('cancelled', 'refunded')
        AND ($3::int IS NULL OR p.category_id = $3::int)`,
    [from, to, categoryId]
  );
  return {
    totals: shapeProfit(totals.rows[0] || {}),
    products: rows.map((r) => ({
      productId: r.product_id,
      name: r.product_name || "Product removed",
      category: r.category_name || "Uncategorised",
      ...shapeProfit(r),
    })),
  };
}

async function categoryReport({ from, to }) {
  const { rows } = await db.query(
    `SELECT COALESCE(c.name, 'Uncategorised') AS category, ${profitColumns("oi")}
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN categories c ON c.id = p.category_id
      WHERE o.created_at::date BETWEEN $1::date AND $2::date
        AND o.payment_status = 'paid' AND o.status NOT IN ('cancelled', 'refunded')
      GROUP BY 1 ORDER BY revenue_p DESC`,
    [from, to]
  );
  return rows.map((r) => ({ category: r.category, ...shapeProfit(r) }));
}

// ---------------------------------------------------------------
// Payment methods (completed sales only)
// ---------------------------------------------------------------
async function paymentMethodReport({ from, to }) {
  const { rows } = await db.query(
    `SELECT CASE WHEN o.stripe_payment_intent_id IS NOT NULL THEN 'card_stripe' ELSE 'paid_no_online_record' END AS method,
            COUNT(*)::int AS orders,
            ROUND(SUM(o.total) * 100)::bigint AS total_p
       FROM orders o
      WHERE o.created_at::date BETWEEN $1::date AND $2::date
        AND o.payment_status = 'paid' AND o.status NOT IN ('cancelled', 'refunded')
      GROUP BY 1 ORDER BY 1`,
    [from, to]
  );
  const LABELS = {
    card_stripe: "Card (Stripe)",
    paid_no_online_record: "Paid, no Stripe payment record",
  };
  return rows.map((r) => ({ method: r.method, label: LABELS[r.method], orders: num(r.orders), revenue: pounds(r.total_p) }));
}

// ---------------------------------------------------------------
// Delivery performance (shipments of completed orders)
// ---------------------------------------------------------------
async function deliveryReport({ from, to }) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS shipments,
            COUNT(*) FILTER (WHERE s.tracking_status = 'delivered')::int AS delivered,
            COUNT(*) FILTER (WHERE s.tracking_status NOT IN ('delivered', 'cancelled', 'returned'))::int AS open,
            COUNT(*) FILTER (WHERE s.tracking_status = 'returned')::int AS returned,
            COUNT(*) FILTER (WHERE s.tracking_status = 'delivered' AND s.estimated_delivery_date IS NOT NULL)::int AS with_estimate,
            COUNT(*) FILTER (WHERE s.tracking_status = 'delivered' AND s.estimated_delivery_date IS NOT NULL
                               AND s.delivered_at::date <= s.estimated_delivery_date)::int AS on_time,
            ROUND(AVG(EXTRACT(EPOCH FROM (s.delivered_at - s.dispatched_at)) / 3600)
                  FILTER (WHERE s.tracking_status = 'delivered' AND s.delivered_at IS NOT NULL AND s.dispatched_at IS NOT NULL)::numeric, 1) AS avg_hours
       FROM order_shipments s
       JOIN orders o ON o.id = s.order_id
      WHERE o.created_at::date BETWEEN $1::date AND $2::date
        AND o.payment_status = 'paid' AND o.status NOT IN ('cancelled', 'refunded')`,
    [from, to]
  );
  const r = rows[0];
  return {
    shipments: r.shipments,
    delivered: r.delivered,
    open: r.open,
    returned: r.returned,
    onTimeRatePct: r.with_estimate ? Math.round((r.on_time / r.with_estimate) * 1000) / 10 : null,
    onTimeBasis: r.with_estimate,
    averageHoursDispatchToDelivery: r.avg_hours === null ? null : Number(r.avg_hours),
  };
}

// ---------------------------------------------------------------
// Inventory valuation (current snapshot) and supplier purchasing costs
// ---------------------------------------------------------------
async function inventoryValuationRows() {
  const { rows } = await db.query(
    `SELECT i.id, i.sku, i.stock_quantity, i.last_unit_cost_pence, i.is_active,
            p.name AS product_name, pv.option_label AS variant_label
       FROM inventory_items i
       LEFT JOIN products p ON p.id = i.product_id
       LEFT JOIN product_variants pv ON pv.id = i.product_variant_id
      WHERE i.is_active
      ORDER BY p.name NULLS LAST, i.id`
  );
  return rows.map((r) => {
    const hasCost = r.last_unit_cost_pence !== null;
    const value = hasCost ? r.stock_quantity * r.last_unit_cost_pence : null;
    return {
      inventoryItemId: r.id,
      sku: r.sku,
      name: r.product_name || "Product removed",
      variant: r.variant_label || null,
      stock: r.stock_quantity,
      unitCost: hasCost ? pounds(r.last_unit_cost_pence) : null,
      value: value === null ? null : pounds(value),
      valued: hasCost,
    };
  });
}

async function inventoryValuation() {
  const items = await inventoryValuationRows();
  const valued = items.filter((i) => i.valued);
  const unvalued = items.filter((i) => !i.valued && i.stock > 0);
  return {
    trackedItems: items.length,
    unitsInStock: items.reduce((s, i) => s + i.stock, 0),
    valuedAtCost: pounds(valued.reduce((s, i) => s + Math.round(i.value * 100), 0)),
    itemsWithStockNoCost: unvalued.length,
    items,
  };
}

async function supplierCostReport({ from, to }) {
  const { rows } = await db.query(
    `SELECT s.id, s.name,
            COUNT(DISTINCT r.id)::int AS deliveries,
            SUM(rl.quantity_received)::int AS units_received,
            SUM(rl.quantity_received * pol.unit_cost_pence)::bigint AS cost_p
       FROM purchase_order_receipt_lines rl
       JOIN purchase_order_receipts r ON r.id = rl.receipt_id
       JOIN purchase_order_lines pol ON pol.id = rl.purchase_order_line_id
       JOIN purchase_orders po ON po.id = r.purchase_order_id
       JOIN suppliers s ON s.id = po.supplier_id
      WHERE r.received_at::date BETWEEN $1::date AND $2::date
      GROUP BY s.id, s.name
      ORDER BY cost_p DESC`,
    [from, to]
  );
  return rows.map((r) => ({
    supplierId: r.id,
    supplier: r.name,
    deliveries: r.deliveries,
    unitsReceived: r.units_received,
    cost: pounds(r.cost_p),
  }));
}

module.exports = {
  METHODOLOGY,
  PERIODS,
  salesSummary,
  salesTrend,
  productReport,
  categoryReport,
  paymentMethodReport,
  deliveryReport,
  inventoryValuation,
  inventoryValuationRows,
  supplierCostReport,
};