// Rabbora Living — customer notification centre API (Phase 4, Batch 1).
// Mounted at /api/customer-notifications behind requireAuth. Every read and
// change is limited to the signed-in customer's own notifications.
//
//   GET  /api/customer-notifications?limit=20&unread=true   list + unread count
//   POST /api/customer-notifications/:id/read               mark one as read
//   POST /api/customer-notifications/read-all               mark all as read

const service = require("../services/customerNotificationService");
const { parseId } = require("../utils/validate");
const { notFound } = require("../utils/AppError");

exports.list = async (req, res) => {
  const unreadOnly = req.query.unread === "true";
  res.json(await service.listForUser(req.user.id, { limit: req.query.limit, unreadOnly }));
};

exports.markRead = async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) throw notFound("Notification not found.");
  res.json({ notification: await service.markRead(req.user.id, id) });
};

exports.markAllRead = async (req, res) => {
  res.json(await service.markAllRead(req.user.id));
};