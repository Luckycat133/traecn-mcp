'use strict';

/**
 * Route Table — single source of truth for URL → handler mapping.
 */

const handlerModules = [
  require('./handlers/status'),
  require('./handlers/tasks'),
  require('./handlers/delegate'),
  require('./handlers/task-events'),
  require('./handlers/unified-agent'),
  require('./handlers/batch'),
  require('./handlers/sessions'),
  require('./handlers/solo-chat'),
  require('./handlers/trae-control'),
  require('./handlers/queue'),
  require('./handlers/project'),
  require('./handlers/task-actions'),
  require('./handlers/settings'),
  require('./handlers/dialog'),
  require('./handlers/preflight'),
  require('./handlers/config'),
  require('./handlers/driver-dispatch'),
];

// Core static/documentation/check-in routes bound directly on Gateway.
const gatewayRoutes = [
  { method: 'GET', path: '/', handler: '_handleRoot', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/assets/web-console/styles.css', handler: '_handleWebConsoleAsset', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/assets/web-console/state.js', handler: '_handleWebConsoleAsset', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/assets/web-console/app.js', handler: '_handleWebConsoleAsset', requiresAuth: false, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/openapi.json', handler: '_handleOpenApiSpec', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'GET', path: '/api/trae/check-in', handler: '_handleCheckIn', requiresAuth: true, requiresRateLimit: true, requiresBody: false },
  { method: 'POST', path: '/api/trae/check-in', handler: '_handleCheckIn', requiresAuth: true, requiresRateLimit: true, requiresBody: true },
];

const ROUTES = handlerModules.flatMap((mod) => mod.ROUTES || []).concat(gatewayRoutes);

function compilePath(pattern) {
  const segments = pattern.split('/').filter(Boolean);
  const paramNames = [];
  const parts = segments.map((seg) => {
    if (seg.startsWith(':')) {
      paramNames.push(seg.slice(1));
      return '([^/]+)';
    }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  const re = new RegExp('^/' + parts.join('/') + '/?$');
  return { re, paramNames };
}

const COMPILED_ROUTES = ROUTES.map((route) => ({
  ...route,
  ...compilePath(route.path),
}));

function matchRoute(method, pathname) {
  if (!method || !pathname) return null;
  let exactPathname;
  try {
    exactPathname = decodeURI(pathname);
  } catch {
    exactPathname = pathname;
  }

  for (const route of COMPILED_ROUTES) {
    if (route.method !== method) continue;
    if (route.path === exactPathname) {
      return { route, params: {} };
    }
  }

  for (const route of COMPILED_ROUTES) {
    if (route.method !== method) continue;
    const m = pathname.match(route.re);
    if (!m) continue;
    const params = {};
    try {
      route.paramNames.forEach((name, idx) => {
        params[name] = decodeURIComponent(m[idx + 1]);
      });
    } catch {
      return null;
    }
    return { route, params };
  }

  return null;
}

function resolveHandler(gateway, handlerName) {
  if (!handlerName) return null;
  if (handlerName.startsWith('_handleDriverAction:')) {
    const driverName = handlerName.slice('_handleDriverAction:'.length);
    const fn = gateway._handleDriverAction;
    if (typeof fn !== 'function') return null;
    return (req, res) => fn.call(gateway, req, res, driverName);
  }
  return typeof gateway[handlerName] === 'function' ? gateway[handlerName].bind(gateway) : null;
}

module.exports = {
  ROUTES,
  COMPILED_ROUTES,
  matchRoute,
  resolveHandler,
  compilePath,
};
