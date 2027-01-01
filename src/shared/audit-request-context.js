'use strict';

const { redactDiagnosticText, redactUrl, ownData } = require('./log-sanitizer');

// An IncomingMessage and its headers are not an authenticated identity.
// Gateway publishes a private request-scoped receipt only at its actual auth
// boundary. No raw credential becomes a property of the request/log record.
const requests = new WeakMap();

function beginAuditRequest(req, { requestId, authHeader, token }) {
  requests.set(req, {
    requestId,
    authHeader: typeof authHeader === 'string' ? authHeader : null,
    token: typeof token === 'string' ? token : null,
    authenticated: false
  });
}

function markAuditAuthenticated(req) {
  const receipt = requests.get(req);
  if (receipt?.token) receipt.authenticated = true;
}

function finishAuditRequest(req) {
  requests.delete(req);
}

function auditIdentity(req) {
  const receipt = requests.get(req);
  return {
    requestId: receipt?.requestId,
    authenticated: receipt?.authenticated === true
  };
}

function requestDiagnosticOptions(req) {
  const receipt = requests.get(req);
  return {
    additionalKeys: receipt?.authHeader ? [receipt.authHeader] : [],
    knownSecrets: receipt?.token ? [receipt.token] : []
  };
}

function safeRequestUrl(req) {
  const options = requestDiagnosticOptions(req);
  return redactDiagnosticText(redactUrl(ownData(req, 'url'), options.additionalKeys), options);
}

module.exports = {
  beginAuditRequest, markAuditAuthenticated, finishAuditRequest, auditIdentity,
  requestDiagnosticOptions, safeRequestUrl
};
