'use strict';

/**
 * Web Console static shell/assets, OpenAPI JSON specification, and daily
 * TraeCN check-in HTTP handlers.
 */

const { parseBody, staticResponse } = require('../request-gate');
const { WEB_CONSOLE_CSP, getWebConsoleAsset, renderChatUI } = require('../chat-ui');
const { generateOpenAPISpec } = require('../openapi');
const { parseRequestUrl } = require('./helpers');

const ROUTES = [
  { method: 'GET', path: '/', handler: '_handleRoot', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/assets/web-console/styles.css', handler: '_handleWebConsoleAsset', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/assets/web-console/state.js', handler: '_handleWebConsoleAsset', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/assets/web-console/app.js', handler: '_handleWebConsoleAsset', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/openapi.json', handler: '_handleOpenApiSpec', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/trae/check-in', handler: '_handleCheckIn', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'POST', path: '/api/trae/check-in', handler: '_handleCheckIn', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
];

function handleRoot(req, res, ctx) {
  return ctx._html(req, res, renderChatUI(), 200, {
    'Content-Security-Policy': WEB_CONSOLE_CSP,
  });
}

function handleWebConsoleAsset(req, res, ctx) {
  const { pathname } = parseRequestUrl(req);
  const asset = getWebConsoleAsset(pathname);
  if (!asset) return ctx._json(req, res, { error: 'Not found' }, 404);
  return staticResponse(res, asset.body, asset.contentType, 200, {
    ...ctx._corsHeaders(req),
    'Content-Security-Policy': WEB_CONSOLE_CSP,
  });
}

function handleOpenApiSpec(req, res, ctx) {
  return ctx._json(req, res, generateOpenAPISpec());
}

async function handleCheckIn(req, res, ctx) {
  const claim = req.method === 'POST';
  if (claim && (await parseBody(req)).confirm !== true) {
    return ctx._json(req, res, { error: 'confirm must be true to claim daily check-in' }, 400);
  }
  return ctx._json(req, res, await ctx._runCheckIn({ claim }));
}

module.exports = {
  ROUTES,
  handleRoot,
  handleWebConsoleAsset,
  handleOpenApiSpec,
  handleCheckIn,
};
