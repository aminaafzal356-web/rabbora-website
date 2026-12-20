// Rabbora Living — customer account settings (Phase 4). Mounted at /api/customer-account.
// Every route needs a signed-in customer. Each one only ever reads or changes
// the caller's own settings.

const express = require("express");
const { requireAuth } = require("../middleware/auth");
const c = require("../controllers/phase4Controller");

const router = express.Router();

router.use(requireAuth);

router.get("/delivery-preferences", c.getAccountPreferences);
router.put("/delivery-preferences", c.saveAccountPreferences);

router.get("/sms", c.getSmsConsent);
router.post("/sms/consent", c.grantSmsConsent);
router.post("/sms/withdraw", c.withdrawSmsConsent);

module.exports = router;