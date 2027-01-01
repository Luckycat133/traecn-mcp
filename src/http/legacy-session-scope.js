'use strict';

const path = require('node:path');
const { uiError } = require('./ui-turn-ownership');

function normalizedProjectPath(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw uiError('INVALID_PROJECT_PATH', 'projectPath must be a nonempty string or null.', 400);
  }
  return path.resolve(value.trim());
}

function resolveLegacySession(ctx, body, routeSessionId = null) {
  const bodyId = body.sessionId;
  if (bodyId !== undefined && bodyId !== null && (typeof bodyId !== 'string' || !bodyId.trim())) {
    throw uiError('INVALID_SESSION_ID', 'sessionId must be a nonempty string.', 400);
  }
  if (routeSessionId && bodyId && routeSessionId !== bodyId.trim()) {
    throw uiError('SESSION_ID_CONFLICT', 'The route and body identify different sessions.');
  }
  const sessionId = routeSessionId || (bodyId ? bodyId.trim() : null);
  const session = sessionId ? ctx.sessions?.get(sessionId) : null;
  if (sessionId && !session) throw uiError('SESSION_NOT_FOUND', 'Session not found', 404);
  const requested = normalizedProjectPath(body.projectPath);
  const bound = normalizedProjectPath(session?.projectPath);
  if (requested && bound && requested !== bound) {
    throw uiError('SESSION_WORKSPACE_CONFLICT', 'The requested project differs from the session workspace.');
  }
  return { sessionId, session, projectPath:requested || bound || null };
}

function verifyLegacySession(ctx, scope) {
  if (scope.sessionId && ctx.sessions?.get(scope.sessionId) !== scope.session) {
    throw uiError('SESSION_NOT_FOUND', 'The original session is no longer available.', 404);
  }
}

module.exports = { normalizedProjectPath, resolveLegacySession, verifyLegacySession };
