// Rabbora Living — suppliers, purchase orders and goods receiving (admin only).

const svc = require("../services/purchasingService");
const { check, parseId, pagination } = require("../utils/validate");
const { notFound, badRequest } = require("../utils/AppError");
const { toPence } = require("../utils/pricing");

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateOpts = (label) => ({ pattern: DATE, patternMessage: `${label} must be a date as YYYY-MM-DD.`, max: 10 });
const bool = (v) => (v === undefined ? undefined : v === true || v === "true");

// Purchase lines: { inventoryItemId, quantity, unitCost (pounds, optional) } -> pence.
function parsePurchaseLines(raw, { required }) {
  if (raw === undefined) {
    if (required) throw badRequest("Add at least one product to the order.");
    return undefined;
  }
  if (!Array.isArray(raw)) throw badRequest("Lines must be a list.");
  return raw.map((l) => {
    const d = check(l)
      .id("inventoryItemId", { required: true })
      .int("quantity", { required: true, min: 1, max: 100000 })
      .money("unitCost", { allowZero: true })
      .done();
    return {
      inventoryItemId: d.inventoryItemId,
      quantity: d.quantity,
      unitCostPence: d.unitCost === undefined ? undefined : toPence(d.unitCost),
    };
  });
}

// Delivery lines: { lineId, quantity }.
function parseDeliveryLines(raw) {
  if (!Array.isArray(raw) || !raw.length) throw badRequest("Enter a quantity for at least one product.");
  return raw.map((l) => {
    const d = check(l).id("lineId", { required: true }).int("quantity", { required: true, min: 1, max: 100000 }).done();
    return { lineId: d.lineId, quantity: d.quantity };
  });
}

function needId(raw, what) {
  const id = parseId(raw);
  if (!id) throw notFound(`${what} not found.`);
  return id;
}

module.exports = {
  // ----- suppliers -----
  listSuppliers: async (req, res) => {
    const { limit, offset, page } = pagination(req.query, 25, 100);
    const active = req.query.active === undefined || req.query.active === "" ? undefined : req.query.active === "true";
    const search = String(req.query.search || "").trim().slice(0, 100);
    const { total, suppliers } = await svc.listSuppliers({ search, active, limit, offset });
    res.status(200).json({ success: true, page, limit, total, suppliers });
  },
  createSupplier: async (req, res) => {
    const d = check(req.body)
      .text("name", { required: true, max: 120 })
      .text("contactName", { max: 120 })
      .email("email")
      .phone("phone")
      .text("address", { max: 500 })
      .text("accountReference", { max: 80 })
      .text("paymentTerms", { max: 120 })
      .text("notes", { max: 2000 })
      .bool("isActive")
      .done();
    res.status(201).json({ success: true, supplier: await svc.createSupplier(d, req.user) });
  },
  getSupplier: async (req, res) => {
    res.status(200).json({ success: true, supplier: await svc.getSupplier(needId(req.params.id, "Supplier")) });
  },
  updateSupplier: async (req, res) => {
    const id = needId(req.params.id, "Supplier");
    const d = check(req.body)
      .text("name", { max: 120 })
      .text("contactName", { max: 120 })
      .email("email")
      .phone("phone")
      .text("address", { max: 500 })
      .text("accountReference", { max: 80 })
      .text("paymentTerms", { max: 120 })
      .text("notes", { max: 2000 })
      .bool("isActive")
      .done();
    res.status(200).json({ success: true, supplier: await svc.updateSupplier(id, d, req.user) });
  },
  // PUT /api/purchasing/suppliers/:id/products { productId, productVariantId?, supplierSku?, unitCost, isActive? }
  saveSupplierProduct: async (req, res) => {
    const id = needId(req.params.id, "Supplier");
    const d = check(req.body)
      .id("productId", { required: true })
      .id("productVariantId")
      .text("supplierSku", { max: 64 })
      .money("unitCost", { required: true, allowZero: true })
      .bool("isActive")
      .done();
    const supplier = await svc.saveSupplierProduct(id, { ...d, unitCostPence: toPence(d.unitCost) }, req.user);
    res.status(200).json({ success: true, supplier });
  },

  // ----- purchase orders -----
  listOrders: async (req, res) => {
    const { limit, offset, page } = pagination(req.query, 25, 100);
    const status = req.query.status ? String(req.query.status) : "";
    if (status && !svc.PO_STATUSES.includes(status)) throw badRequest("Unknown purchase order status.");
    const { total, orders } = await svc.listPurchaseOrders({
      status,
      supplierId: parseId(String(req.query.supplierId || "")),
      search: String(req.query.search || "").trim().slice(0, 100),
      limit,
      offset,
    });
    res.status(200).json({ success: true, page, limit, total, orders });
  },
  createOrder: async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const d = check(body)
      .id("supplierId", { required: true })
      .text("expectedDate", dateOpts("Expected date"))
      .text("supplierReference", { max: 80 })
      .text("notes", { max: 2000 })
      .done();
    const lines = parsePurchaseLines(body.lines, { required: true });
    res.status(201).json({ success: true, order: await svc.createPurchaseOrder({ ...d, lines }, req.user) });
  },
  getOrder: async (req, res) => {
    res.status(200).json({ success: true, order: await svc.getPurchaseOrder(needId(req.params.id, "Purchase order")) });
  },
  updateOrder: async (req, res) => {
    const id = needId(req.params.id, "Purchase order");
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const d = check(body)
      .text("expectedDate", dateOpts("Expected date"))
      .text("supplierReference", { max: 80 })
      .text("notes", { max: 2000 })
      .done();
    const lines = parsePurchaseLines(body.lines, { required: false });
    const out = { ...d, lines };
    if (!Object.keys(d).length && lines === undefined) throw badRequest("Nothing to update.");
    res.status(200).json({ success: true, order: await svc.updatePurchaseOrder(id, out, req.user) });
  },
  submitOrder: async (req, res) => {
    res.status(200).json({ success: true, order: await svc.submitPurchaseOrder(needId(req.params.id, "Purchase order"), req.user) });
  },
  confirmOrder: async (req, res) => {
    const d = check(req.body && typeof req.body === "object" ? req.body : {}).text("supplierReference", { max: 80 }).done();
    res.status(200).json({ success: true, order: await svc.confirmPurchaseOrder(needId(req.params.id, "Purchase order"), d, req.user) });
  },
  cancelOrder: async (req, res) => {
    res.status(200).json({ success: true, order: await svc.cancelPurchaseOrder(needId(req.params.id, "Purchase order"), req.user) });
  },
  // POST /api/purchasing/orders/:id/receipts { clientKey, deliveryReference?, note?, lines: [{lineId, quantity}] }
  receive: async (req, res) => {
    const id = needId(req.params.id, "Purchase order");
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const d = check(body)
      .text("clientKey", { required: true, min: 8, max: 64 })
      .text("deliveryReference", { max: 80 })
      .text("note", { max: 500 })
      .done();
    const lines = parseDeliveryLines(body.lines);
    res.status(201).json({ success: true, order: await svc.receivePurchaseOrder(id, { ...d, lines }, req.user) });
  },

  // ----- supplier invoices -----
  listInvoices: async (req, res) => {
    const { limit, offset, page } = pagination(req.query, 25, 100);
    const { total, invoices } = await svc.listSupplierInvoices({
      supplierId: parseId(String(req.query.supplierId || "")),
      limit,
      offset,
    });
    res.status(200).json({ success: true, page, limit, total, invoices });
  },
  createInvoice: async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const d = check(body)
      .id("supplierId", { required: true })
      .id("purchaseOrderId")
      .text("invoiceNumber", { required: true, max: 80 })
      .text("invoiceDate", { required: true, ...dateOpts("Invoice date") })
      .text("dueDate", dateOpts("Due date"))
      .money("amount", { required: true, allowZero: true })
      .text("notes", { max: 500 })
      .done();
    const { amount, ...rest } = d;
    res.status(201).json({ success: true, invoice: await svc.recordSupplierInvoice({ ...rest, amountPence: toPence(amount) }, req.user) });
  },

  // ----- report -----
  report: async (req, res) => {
    const d = check(req.query)
      .text("from", dateOpts("From"))
      .text("to", dateOpts("To"))
      .done();
    res.status(200).json({ success: true, report: await svc.purchasingReport(d) });
  },
};