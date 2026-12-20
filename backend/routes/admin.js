// Rabbora Living — admin panel API (admins only)
//   GET /api/admin/stats             dashboard figures (counts from the database)
//   GET /api/admin/products          all products incl. inactive (?search=&categoryId=
//                                    &status=active|inactive|all&featured=true
//                                    &bestSeller=true&page=&limit=)
//   GET /api/admin/products/:id      one product incl. inactive, with every size
//                                    and its fabric / storage links
//   GET /api/admin/categories        all categories incl. inactive + product counts (?search=)
//   GET /api/admin/fabrics           all fabrics incl. inactive + product counts (?search=&status=)
//   GET /api/admin/fabrics/:id/products          products that offer this fabric
//   GET /api/admin/storage-options               all storage options + product counts
//   GET /api/admin/storage-options/:id/products  products that offer this option
//   GET /api/admin/inventory         stock records + not-tracked products
//                                    (?search=&filter=all|low|out|tracked|untracked&page=&limit=)
//   GET /api/admin/orders            orders + status counts (?search=&status=&paymentStatus=&page=)
//   GET /api/admin/customers         accounts + order count / total spent (?search=&role=&status=&page=)
//   GET /api/admin/customers/:id     one account: addresses, orders, wishlist / review counts
//   GET /api/admin/reviews           every review + counts (?search=&status=pending|approved&page=)
//   GET /api/admin/reviews/:id       one review
//   GET   /api/admin/fabric-sample-requests       Fabric Samples form requests + status counts
//                                                (?search=&status=new|read|in_progress|completed|cancelled&page=&limit=)
//   GET   /api/admin/fabric-sample-requests/:id   one request
//   PATCH /api/admin/fabric-sample-requests/:id   { status }
//   GET   /api/admin/contact-messages             Contact form messages + status counts (same filters)
//   GET   /api/admin/contact-messages/:id         one message
//   PATCH /api/admin/contact-messages/:id         { status }
//   GET   /api/admin/newsletter-subscribers       newsletter subscribers + counts (?status=&search=&page=&limit=)
//   GET   /api/admin/newsletter-subscribers/export.csv   CSV download (same filters)
//   GET   /api/admin/newsletter-subscribers/:id   one subscriber
//   PATCH /api/admin/newsletter-subscribers/:id   { status: "unsubscribed" }
//
// Changes use the existing admin endpoints:
//   POST  /api/products, PATCH /api/products/:id,
//   POST  /api/products/:id/variants, PATCH /api/products/:id/variants/:variantId
//   POST  /api/categories, PATCH /api/categories/:id
//   POST  /api/fabrics, PATCH /api/fabrics/:id
//   POST  /api/storage-options, PATCH /api/storage-options/:id
//   PUT   /api/products/:id/fabrics, PUT /api/products/:id/storage-options
//   POST/PATCH/DELETE /api/products/:id/images[/:imageId], PUT /api/products/:id/images/order
//   POST  /api/inventory, PATCH /api/inventory/:id
//   GET   /api/orders/:id (order detail), PATCH /api/orders/:id { status }
//   PATCH /api/users/:id { isActive }
//   PATCH /api/reviews/:id/approval { approved }
//
// router.use(requireAdmin): logged out -> 401, customer -> 403.

const express = require("express");
const c = require("../controllers/adminController");
const enquiries = require("../controllers/enquiryController");
const notifications = require("../controllers/notificationController");
const newsletter = require("../controllers/newsletterController");
const tracking = require("../controllers/orderTrackingController");
const customerEmails = require("../controllers/customerEmailController");
const { requireAdmin } = require("../middleware/auth");

const router = express.Router();
router.use(requireAdmin);

router.get("/stats", c.stats);
router.get("/products", c.listProducts);
router.get("/products/:id", c.getProduct);
router.get("/categories", c.listCategories);
router.get("/fabrics", c.listFabrics);
router.get("/fabrics/:id/products", c.fabricProducts);
router.get("/storage-options", c.listStorageOptions);
router.get("/storage-options/:id/products", c.storageProducts);
router.get("/inventory", c.listInventory);
router.get("/orders", c.listOrders);
router.get("/customers", c.listCustomers);
router.get("/customers/:id", c.getCustomer);
router.get("/reviews", c.listReviews);
router.get("/reviews/:id", c.getReview);

// Website forms (database/enquiries.sql)
router.get("/fabric-sample-requests", enquiries.adminListFabricSampleRequests);
router.get("/fabric-sample-requests/:id", enquiries.adminGetFabricSampleRequest);
router.patch("/fabric-sample-requests/:id", enquiries.adminUpdateFabricSampleRequest);
router.get("/contact-messages", enquiries.adminListContactMessages);
router.get("/contact-messages/:id", enquiries.adminGetContactMessage);
router.patch("/contact-messages/:id", enquiries.adminUpdateContactMessage);

// Newsletter subscribers (database/newsletter.sql). The CSV route must come
// before ":id" so "export.csv" is not read as an id.
router.get("/newsletter-subscribers", newsletter.adminList);
router.get("/newsletter-subscribers/export.csv", newsletter.adminExportCsv);
router.get("/newsletter-subscribers/:id", newsletter.adminGet);
router.patch("/newsletter-subscribers/:id", newsletter.adminUpdate);
router.delete("/newsletter-subscribers/:id", newsletter.adminDelete);

// Admin notifications (bell in the header). read-all is registered before
// ":id" routes so it is never read as an id.
router.get("/notifications", notifications.list);
router.get("/notifications/poll", notifications.poll);
router.post("/notifications/read-all", notifications.markAllRead);
router.post("/notifications/:id/read", notifications.markRead);
router.get("/notification-preferences", notifications.getPreferences);
router.put("/notification-preferences", notifications.updatePreferences);

// Order tracking: parcels per order (database/order_tracking.sql). Admin only.
router.get("/couriers", tracking.listCouriers);
router.get("/orders/:orderId/tracking", tracking.getTracking);
router.post("/orders/:orderId/parcels", tracking.createParcel);
router.patch("/orders/:orderId/parcels/:parcelId", tracking.updateParcel);
router.post("/orders/:orderId/parcels/:parcelId/status", tracking.changeStatus);
router.post("/orders/:orderId/parcels/:parcelId/events", tracking.addEvent);
router.get("/orders/:orderId/parcels/:parcelId/events", tracking.listEvents);
router.post("/orders/:orderId/parcels/:parcelId/courier-sync", tracking.courierSync);

// Customer emails: tracking emails and order confirmations (status, attempts,
// last error) and the manual Retry. Admin only, via requireAdmin above.
router.get("/customer-emails", customerEmails.list);
router.post("/customer-emails/:kind/:id/retry", customerEmails.retry);

// Phase 2: customer requests (delivery instructions, rescheduling, issues,
// returns) and the delivery analytics report. Admin only, via requireAdmin above.
const adminRequests = require("../controllers/adminRequestsController");
router.get("/orders/:orderId/delivery-preferences", adminRequests.preferences);
router.get("/reschedule-requests", adminRequests.listReschedules);
router.post("/reschedule-requests/:requestId/decision", adminRequests.decideReschedule);
// Phase 4 support tickets: list, thread, status, replies, internal notes, images.
// (These replace the Phase 2 issue handlers on the same URLs.)
const supportTickets = require("../controllers/supportTicketsController");
router.get("/issues", supportTickets.adminListIssues);
router.get("/issues/:issueId", supportTickets.adminGetIssue);
router.patch("/issues/:issueId", supportTickets.adminUpdateIssue);
router.post("/issues/:issueId/messages", supportTickets.adminReply);
router.post("/issues/:issueId/notes", supportTickets.adminNote);
router.get("/issues/:issueId/attachments/:attachmentId", supportTickets.adminAttachment);
router.get("/staff-members", supportTickets.staffMembers);
router.get("/returns", adminRequests.listReturns);
router.patch("/returns/:returnId", adminRequests.updateReturn);
router.get("/delivery-analytics", adminRequests.analytics);

// Phase 4: delivery services, feedback and SMS (controllers/phase4Controller.js)
router.get("/delivery-options", require("../controllers/phase4Controller").adminListOptions);
router.post("/delivery-options", require("../controllers/phase4Controller").adminCreateOption);
router.patch("/delivery-options/:id", require("../controllers/phase4Controller").adminUpdateOption);
router.get("/feedback", require("../controllers/phase4Controller").adminListFeedback);
router.patch("/feedback/:id/visibility", require("../controllers/phase4Controller").adminSetFeedbackVisibility);
router.get("/sms", require("../controllers/phase4Controller").adminSmsStatus);
router.post("/sms/process", require("../controllers/phase4Controller").adminProcessSms);

// Phase 2 proof of delivery: photo and signature per delivered parcel.
const proofOfDelivery = require("../controllers/proofOfDeliveryController");
router.get("/orders/:orderId/proofs", proofOfDelivery.adminList);
router.get("/orders/:orderId/parcels/:parcelNumber/proof/:kind", proofOfDelivery.adminImage);
router.post("/orders/:orderId/parcels/:parcelNumber/proof", proofOfDelivery.adminUpload);

module.exports = router;