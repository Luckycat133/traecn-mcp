'use strict';

/**
 * Status / capabilities / readiness / metrics handlers.
 *
 * Each handler is `function handleX(req, res, ctx)` — they take the gateway
 * instance as `ctx` so they can call into the same fields they used as
 * `this.<x>` previously.
 */

const { globalMetrics } = require('../../shared/metrics');
const { buildCapabilities } = require('../../capabilities');
const { listCommands } = require('../../client/command-set');
const {withOwnedUiTurn}=require('../ui-turn-ownership');

const ROUTES = [
  { method: 'GET', path: '/api/status', handler: '_handleStatus', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/capabilities', handler: '_handleCapabilities', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/readiness', handler: '_handleReadiness', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/metrics', handler: '_handleMetrics', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/metrics.json', handler: '_handleMetricsJson', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
];

function handleStatus(req, res, ctx) {
  return ctx._statusSnapshot().then((snapshot) => ctx._json(req, res, snapshot));
}

function handleCapabilities(req, res, ctx) {
  return ctx._json(req, res, buildCapabilities({ commands: listCommands() }));
}

function handleReadiness(req, res, ctx) {
  return withOwnedUiTurn(ctx,req,res,async owner=>ctx._json(req,res,await owner.call('checkReadiness')));
}

function handleMetrics(req, res, ctx) {
  // Refresh volatile gauges so scrapers see fresh values.
  try {
    ctx._refreshMetricsGauges();
  } catch {
    /* never fail the scrape */
  }
  const body = (ctx.metricsCollector || globalMetrics).toPrometheus();
  res.writeHead(200, {
    'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function handleMetricsJson(req, res, ctx) {
  try {
    ctx._refreshMetricsGauges();
  } catch {
    /* never fail the scrape */
  }
  ctx._json(req, res, (ctx.metricsCollector || globalMetrics).getMetrics());
}

module.exports = {
  ROUTES,
  handleStatus,
  handleCapabilities,
  handleReadiness,
  handleMetrics,
  handleMetricsJson,
};
