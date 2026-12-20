// Rabbora Living — orders API (logged in). No payment yet.
//   POST  /api/orders              place an order from my basket (cart is emptied)
//   GET   /api/orders              my orders (admins: ?all=true&status=…)
//   GET   /api/orders/:id          one order with its lines (own, or admin)
//   GET   /api/orders/:id/tracking shipments and tracking history (own, or admin)
//   POST  /api/orders/:id/cancel   cancel my order while it is pending and unpaid
//   PATCH /api/orders/:id          admin: change status / payment status

const express = require("express");
const c = require("../controllers/orderController");
const { requireAuth, requireAdmin } = require("../middleware/auth");

const router = express.Router();

router.post("/", requireAuth, c.create);
router.get("/", requireAuth, c.list);
router.get("/:id", requireAuth, c.get);
router.get("/:id/tracking", requireAuth, require("../controllers/customerTrackingController").ownOrderTracking);
router.get("/:id/parcels/:parcelNumber/location", requireAuth, require("../controllers/customerTrackingController").ownParcelLocation);
router.post("/:id/cancel", requireAuth, c.cancel);

// Phase 2 proof of delivery (owner only; the controller checks the order owner).
const proofOfDelivery = require("../controllers/proofOfDeliveryController");
router.get("/:id/proofs", requireAuth, proofOfDelivery.customerList);
router.get("/:id/parcels/:parcelNumber/proof/:kind", requireAuth, proofOfDelivery.customerImage);

// Phase 2 customer requests. Each handler checks the order belongs to the caller.
const customerRequests = require("../controllers/customerRequestsController");
router.get("/:id/delivery-preferences", requireAuth, customerRequests.getPreferences);
router.put("/:id/delivery-preferences", requireAuth, customerRequests.savePreferences);
router.get("/:id/reschedule-requests", requireAuth, customerRequests.listReschedules);
router.post("/:id/parcels/:parcelNumber/reschedule-requests", requireAuth, customerRequests.requestReschedule);
router.post("/:id/reschedule-requests/:requestId/cancel", requireAuth, customerRequests.cancelReschedule);
// Phase 4 support tickets (replaces the Phase 2 issue handlers; same URLs, a
// superset of the same data). Each handler checks the order belongs to the caller.
const supportTickets = require("../controllers/supportTicketsController");
router.get("/:id/issues", requireAuth, supportTickets.listIssues);
router.post("/:id/issues", requireAuth, supportTickets.reportIssue);
router.get("/:id/issues/:issueId", requireAuth, supportTickets.getIssue);
router.post("/:id/issues/:issueId/messages", requireAuth, supportTickets.customerReply);
router.get("/:id/issues/:issueId/attachments/:attachmentId", requireAuth, supportTickets.customerAttachment);
router.get("/:id/returns", requireAuth, customerRequests.listReturns);
router.post("/:id/returns", requireAuth, customerRequests.requestReturn);

// Phase 4: premium delivery services and delivery ratings (controllers/phase4Controller.js)
router.get("/:id/delivery-options", requireAuth, require("../controllers/phase4Controller").getOrderOptions);
router.put("/:id/delivery-options", requireAuth, require("../controllers/phase4Controller").selectOrderOption);
router.get("/:id/parcels/:parcelNumber/feedback", requireAuth, require("../controllers/phase4Controller").getParcelFeedback);
router.post("/:id/parcels/:parcelNumber/feedback", requireAuth, require("../controllers/phase4Controller").submitParcelFeedback);
router.patch("/:id", requireAdmin, c.adminUpdate);

module.exports = router;