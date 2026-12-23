// Rabbora Living — automation, alerts and customer insights (admin only).
// Mounted at /api/automation. Every route requires an admin session.

const express = require("express");
const { requireAdmin } = require("../middleware/auth");
const c = require("../controllers/automationController");

const router = express.Router();
router.use(requireAdmin);

router.get("/settings", c.listSettings);
router.patch("/settings/:ruleKey", c.updateSetting);
router.post("/run", c.runChecks);
router.post("/runs/retry-failed", c.retryFailed);
router.get("/runs", c.listRuns);
router.get("/alerts", c.listAlerts);
router.post("/alerts/:id/acknowledge", c.acknowledgeAlert);
router.get("/customers/summary", c.customerSummary);
router.get("/customers/segments", c.customerSegments);
router.get("/customers/list", c.customerList);
router.get("/customers/:userId/history", c.customerHistory);

module.exports = router;