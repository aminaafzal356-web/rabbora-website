// Rabbora Living — customer notification centre routes (Phase 4, Batch 1).
// Mounted at /api/customer-notifications in server.js. Logged in only.

const express = require("express");
const { requireAuth } = require("../middleware/auth");
const controller = require("../controllers/customerNotificationsController");

const router = express.Router();

router.use(requireAuth);
router.get("/", controller.list);
router.post("/read-all", controller.markAllRead);
router.post("/:id/read", controller.markRead);

module.exports = router;