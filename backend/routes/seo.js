// Rabbora Living — search engine files (public, read-only):
//   GET /sitemap.xml   list of public pages for Google Search Console
//   GET /robots.txt    crawl rules + the sitemap address
//
// Mounted in server.js only when the website folder is found, and placed
// after the website file server, so no login session or database work is
// done for these two requests.

const express = require("express");
const { sitemapFor, ROBOTS_TXT } = require("../services/sitemapService");

function createSeoRouter(frontendDir) {
  const router = express.Router();

  router.get("/sitemap.xml", (req, res) => {
    res.type("application/xml; charset=utf-8");
    res.set("Cache-Control", "public, max-age=3600");
    res.send(sitemapFor(frontendDir));
  });

  router.get("/robots.txt", (req, res) => {
    res.type("text/plain; charset=utf-8");
    res.set("Cache-Control", "public, max-age=3600");
    res.send(ROBOTS_TXT);
  });

  return router;
}

module.exports = { createSeoRouter };