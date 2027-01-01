'use strict';

const crypto = require('crypto');
const { parseBody } = require('../request-gate');
const { markIdempotencyEffect } = require('../response-idempotency');
const { withOwnedUiTurn, ensureRequestActive } = require('../ui-turn-ownership');
const { normalizedProjectPath } = require('../legacy-session-scope');
const { handleDelegateAsync } = require('./delegate');

/**
 * sessions handlers.
 *
 * Moved verbatim from src/http/gateway.js. Each handler is now an
 * exported function with signature `function handleX(req, res, ctx, ...pathParams)`
 * taking the gateway instance as `ctx`. Behavior is preserved 1:1.
 *
 * The Gateway retains thin delegating shims (e.g. `_handleCreateSession`) so
 * existing gateway.test.js cases that call `gateway._handleCreateSession(...)`
 * continue to work unchanged.
 */

const ROUTES = [
    {
      "method": "POST",
      "path": "/api/sessions",
      "handler": "_handleCreateSession",
      "idempotency": "legacy-response",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true
    },
    {
      "method": "GET",
      "path": "/api/sessions",
      "handler": "_handleListSessions",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false
    },
    {
      "method": "GET",
      "path": "/api/sessions/:sessionId",
      "handler": "_handleGetSession",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": false,
      "pathParams": [
        "sessionId"
      ]
    },
    {
      "method": "POST",
      "path": "/api/sessions/:sessionId/delegate",
      "handler": "_handleDelegate",
      "idempotency": "legacy-task",
      "requiresAuth": true,
      "requiresRateLimit": true,
      "requiresBody": true,
      "pathParams": [
        "sessionId"
      ]
    }
  ];

async function handleCreateSession(req, res, ctx) {
  const body = await parseBody(req);
  let projectPath;
  try { projectPath = normalizedProjectPath(body.projectPath); }
  catch (error) { return ctx._json(req,res,{error:error.message,code:error.code},error.statusCode); }
  return withOwnedUiTurn(ctx, req, res, async owner => {
    await ctx._assertProjectWorkspace(projectPath);
    owner.check();
    ensureRequestActive(req,res);
    const sessionId = `session_${crypto.randomUUID()}`;
    const session = { id:sessionId, createdAt:new Date().toISOString(), projectPath, messages:[] };
    markIdempotencyEffect(req);
    ctx.sessions.set(sessionId, session);
    return ctx._json(req, res, { sessionId, createdAt:session.createdAt }, 201);
  });
}
function handleListSessions(req, res, ctx) {
  const sessions = Array.from(ctx.sessions.values()).map(s => ({
    id: s.id,
    createdAt: s.createdAt,
    messageCount: s.messages.length
  }));
  ctx._json(req, res, { sessions });
}
function handleGetSession(req, res, ctx, sessionId) {
  const session = ctx.sessions.get(sessionId);
  if (!session) {
    return ctx._json(req, res, { error: 'Session not found' }, 404);
  }
  ctx._json(req, res, session);
}
async function handleDelegate(req, res, ctx, sessionId) {
  // The path-scoped compatibility API is only an adapter. Queue admission,
  // timeout, durable task identity, review and native UI ownership are shared
  // with the three legacy delegate aliases.
  return handleDelegateAsync(req, res, ctx, { routeSessionId:sessionId });
}

module.exports = { ROUTES, handleCreateSession, handleListSessions, handleGetSession, handleDelegate };
