// Rabbora Living — sales, profit and inventory reports (admin only).
// Mounted at /api/reports. Every route requires an admin session.

const express = require("express");
const { requireAdmin } = require("../middleware/auth");
const c = require("../controllers/reportsController");

const router = express.Router();
router.use(requireAdmin);

router.get("/methodology", c.methodology);
router.get("/summary", c.summary);
router.get("/trend", c.trend);
router.get("/products", c.products);
router.get("/best-sellers", c.bestSellers);
router.get("/categories", c.categories);
router.get("/payments", c.payments);
router.get("/delivery", c.delivery);
router.get("/inventory-valuation", c.inventoryValuation);
router.get("/supplier-costs", c.supplierCosts);
router.get("/export", c.exportCsv);

module.exports = router;