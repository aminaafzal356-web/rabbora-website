// Rabbora Living — suppliers, purchase orders, goods receiving, supplier invoices (admin only)
//   GET   /api/purchasing/suppliers                       list (?search=&active=)
//   POST  /api/purchasing/suppliers                       create
//   GET   /api/purchasing/suppliers/:id                   one supplier with its product prices
//   PATCH /api/purchasing/suppliers/:id                   edit, or switch off (isActive: false)
//   PUT   /api/purchasing/suppliers/:id/products          set a product's (or size's) price and SKU
//   GET   /api/purchasing/orders                          list (?status=&supplierId=&search=)
//   POST  /api/purchasing/orders                          create a draft
//   GET   /api/purchasing/orders/:id                      one order with lines, deliveries, invoices
//   PATCH /api/purchasing/orders/:id                      change a draft
//   POST  /api/purchasing/orders/:id/submit               draft -> submitted
//   POST  /api/purchasing/orders/:id/confirm              submitted -> confirmed
//   POST  /api/purchasing/orders/:id/cancel               cancel (only before any goods arrive)
//   POST  /api/purchasing/orders/:id/receipts             record a delivery (partial or complete)
//   GET   /api/purchasing/invoices                        supplier invoices
//   POST  /api/purchasing/invoices                        record a supplier invoice
//   GET   /api/purchasing/report?from=&to=                supplier performance and purchasing totals

const express = require("express");
const c = require("../controllers/purchasingController");
const { requireAdmin } = require("../middleware/auth");

const router = express.Router();
router.use(requireAdmin);

router.get("/suppliers", c.listSuppliers);
router.post("/suppliers", c.createSupplier);
router.get("/suppliers/:id", c.getSupplier);
router.patch("/suppliers/:id", c.updateSupplier);
router.put("/suppliers/:id/products", c.saveSupplierProduct);

router.get("/orders", c.listOrders);
router.post("/orders", c.createOrder);
router.get("/orders/:id", c.getOrder);
router.patch("/orders/:id", c.updateOrder);
router.post("/orders/:id/submit", c.submitOrder);
router.post("/orders/:id/confirm", c.confirmOrder);
router.post("/orders/:id/cancel", c.cancelOrder);
router.post("/orders/:id/receipts", c.receive);

router.get("/invoices", c.listInvoices);
router.post("/invoices", c.createInvoice);

router.get("/report", c.report);

module.exports = router;