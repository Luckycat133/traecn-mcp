'use strict';

/* global document */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { TraeCNAutomationError } = require('./errors');
const { CDPClient } = require('./client');
const { getEnvWithFallback } = require('../shared/utils');
const { runtimeDefault } = require('../config/runtime-schema');
const { raceAbort } = require('../shared/operation-deadline');
const {
  CDP_REQUEST_TIMEOUT_MS, MAX_CDP_RESPONSE_BYTES, positiveBound, normalizePort,
  normalizeDebuggerURL, validTargetId, remainingMs, metadataHTTP, metadataWS,
  versionObject, normalizeWSVersion, normalizeTargetList
} = require('./discovery-transport');

const DEFAULT_DISCOVERY_PORTS = ['9222', '9223', '9224', '9225', '9226', '9230', '9333', '9334'];

const DEFAULT_DISCOVERY_TIMEOUT_MS = 30000;
const DEFAULT_PAGE_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_ATTACHMENT_TIMEOUT_MS = 15000;
const DEFAULT_PROBE_CONCURRENCY = 4;
const MAX_DISCOVERY_CANDIDATES = 128;
const MAX_EXTRA_PORTS = 16;

function discoveryDeadline(options = {}, fallback = DEFAULT_DISCOVERY_TIMEOUT_MS) {
  const own = performance.now() + positiveBound(options.timeoutMs, fallback, 120000);
  return Number.isFinite(options.deadlineAt) ? Math.min(own, options.deadlineAt) : own;
}

function classifyWorkspaceTarget(target = {}) {
  const url = String(target.url || '').split(/[?#]/, 1)[0].toLowerCase();
  if (!url.startsWith('vscode-file:') && !url.startsWith('vscode-app:')) return null;
  if (url.endsWith('/solo/solo-lite.html')) return 'agent';
  if (url.endsWith('/workbench.html')) return 'workbench';
  return null;
}

function classifyTargetSurface(target = {}) {
  const title = String(target.title || '').toLowerCase();
  const url = String(target.url || '').toLowerCase();

  if (classifyWorkspaceTarget(target)) return 'workspace';
  if (
    url.includes('/setup/setup.html') ||
    title.includes('欢迎使用') ||
    title.includes('选择您的主题') ||
    title.includes('快捷键') ||
    title.includes('添加命令行') ||
    title.includes('登录即可') ||
    title.includes('welcome')
  ) {
    return 'setup';
  }

  if (!url && /trae cn|solo/.test(title)) {
    return 'workspace';
  }

  return 'unknown';
}

// Serialized into Runtime.evaluate, so this function must be self-contained.
function readWorkspaceMode(workspaceKind) {
  if (workspaceKind === 'agent') return 'solo';
  if (document.body?.classList.contains('solo-mode')) return 'solo';
  const activeTab = document.querySelector(
    '.icube-mode-tab-item.active, .icube-mode-tab-item.selected, .icube-mode-tab-item[aria-selected="true"]'
  );
  const label = activeTab?.textContent?.trim().toLowerCase() || '';
  if (/solo|agent/.test(label)) return 'solo';
  if (/ide|编辑器/.test(label)) return 'ide';
  if (document.querySelector('.soloaisidebar')?.getClientRects().length) return 'solo';
  if (document.querySelector('.monaco-workbench')?.getClientRects().length) return 'ide';
  return null;
}

function describeCDPSurface(targets = []) {
  const pages = targets.filter(target => target && target.type === 'page');
  if (pages.length === 0) {
    return {
      kind: 'none',
      title: null,
      url: null,
      targetId: null,
      totalPageTargets: 0
    };
  }

  const scored = pages
    .map(target => {
      const kind = classifyTargetSurface(target);
      const rank = classifyWorkspaceTarget(target) ? 4 : kind === 'workspace' ? 3 : kind === 'setup' ? 2 : 1;
      return { target, kind, rank };
    })
    .sort((left, right) => right.rank - left.rank);

  return {
    kind: scored[0].kind,
    title: scored[0].target.title || null,
    url: scored[0].target.url || null,
    targetId: scored[0].target.id || null,
    totalPageTargets: pages.length
  };
}

/**
 * HTTP discovery and browser-level WebSocket fallback share the same
 * bounded transport and return the HTTP metadata shape to their consumers.
 */
async function fetchCDPTargets(host, port, wsPath, options = {}) {
  try {
    return normalizeTargetList(await metadataHTTP(host, port, '/json/list', options), host, port);
  } catch (httpError) {
    options.signal?.throwIfAborted();
    if (wsPath && remainingMs(options.deadlineAt) > 0) {
      try {
        const value = await metadataWS(host, port, wsPath, 'Target.getTargets', options);
        return normalizeTargetList(value?.targetInfos, host, port, true);
      } catch { options.signal?.throwIfAborted(); /* retain the original HTTP diagnostic */ }
    }
    throw httpError;
  }
}

async function fetchCDPVersion(host, port, wsPath, options = {}) {
  try {
    return versionObject(await metadataHTTP(host, port, '/json/version', options));
  } catch (httpError) {
    options.signal?.throwIfAborted();
    if (wsPath && remainingMs(options.deadlineAt) > 0) {
      try {
        const result = await metadataWS(host, port, wsPath, 'Browser.getVersion', options);
        return normalizeWSVersion(result, host, port, wsPath);
      } catch { options.signal?.throwIfAborted(); /* retain the original HTTP diagnostic */ }
    }
    throw httpError;
  }
}

function isTraeCNVersion(version) {
  const browser = String(version?.Browser || '').toLowerCase();
  const userAgent = String(version?.['User-Agent'] || '').toLowerCase();
  const product = /\btrae(?:\s*cn)?(?=[/\s-]|$)/;
  return product.test(browser) || product.test(userAgent);
}

/**
 * Trae CN may publish its dynamic CDP port and browser WebSocket path in
 * ~/Library/Application Support/Trae CN/DevToolsActivePort.
 */
function readDevToolsActivePort(appName) {
  let fd;
  try {
    const file = path.join(os.homedir(), 'Library', 'Application Support', appName, 'DevToolsActivePort');
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024) return null;
    const bytes = Buffer.alloc(1025);
    const count = fs.readSync(fd, bytes, 0, bytes.length, null);
    if (count > 1024) return null;
    const [rawPort, wsPath = ''] = bytes.subarray(0, count).toString('utf8').split(/\r?\n/);
    const port = normalizePort(rawPort);
    if (port) return { port, wsPath: wsPath.trim() };
  } catch {
    // Missing/unreadable/nonregular discovery hints are not authoritative.
  } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } } }
  return null;
}

function uniquePorts(...groups) {
  const ports = [];
  for (const group of groups) {
    for (const raw of group || []) {
      const port = normalizePort(raw);
      if (port && !ports.includes(port)) ports.push(port);
    }
  }
  return ports;
}

async function resolveCDPEndpoint(options = {}) {
  options.signal?.throwIfAborted();
  const deadlineAt = discoveryDeadline(options);
  const timeoutMs = positiveBound(options.requestTimeoutMs, CDP_REQUEST_TIMEOUT_MS, 60000);
  const host = options.host || getEnvWithFallback(
    'TRAECN_CDP_HOST',
    'TRAE_CDP_HOST',
    runtimeDefault('TRAECN_CDP_HOST')
  );
  const configuredPort = options.port || getEnvWithFallback(
    'TRAECN_REMOTE_DEBUGGING_PORT',
    'TRAE_REMOTE_DEBUGGING_PORT',
    runtimeDefault('TRAECN_REMOTE_DEBUGGING_PORT')
  );
  const quickstartPort = getEnvWithFallback('TRAECN_QUICKSTART_REMOTE_DEBUGGING_PORT', 'TRAE_QUICKSTART_REMOTE_DEBUGGING_PORT', '');
  const extraPorts = String(getEnvWithFallback('TRAECN_DISCOVERY_PORTS', 'TRAE_DISCOVERY_PORTS', '') || '')
    .split(',')
    .map(p => p.trim())
    .filter(Boolean).slice(0, MAX_EXTRA_PORTS);

  const devtools = readDevToolsActivePort('Trae CN');
  const wsPathByPort = Object.create(null);
  if (devtools?.wsPath) wsPathByPort[devtools.port] = devtools.wsPath;

  const ports = options.strictPort === true ? uniquePorts([configuredPort]) : uniquePorts(
    [configuredPort],
    [quickstartPort],
    extraPorts,
    [devtools?.port],
    DEFAULT_DISCOVERY_PORTS
  );
  let lastError = null;
  let configuredPortError = null;
  let firstReachable = null;

  for (const port of ports) {
    options.signal?.throwIfAborted();
    if (remainingMs(deadlineAt) <= 0) break;
    const wsPath = wsPathByPort[String(port)] || '';
    try {
      const version = await fetchCDPVersion(host, port, wsPath, { timeoutMs, deadlineAt, signal:options.signal });
      const endpoint = { host, port, version, isTraeCN: isTraeCNVersion(version), wsPathByPort };
      if (endpoint.isTraeCN) {
        const browserUrl = normalizeDebuggerURL(version.webSocketDebuggerUrl, host, port);
        if (browserUrl) {
          const address = new URL(browserUrl);
          if (/^\/devtools\/browser\/[^/]+$/.test(address.pathname)) {
            // A verified HTTP version can supply the browser socket hint
            // even when /json/list itself is unavailable. Never follow an
            // advertised browser socket on a different authority.
            wsPathByPort[port] = address.pathname + address.search;
          }
        }
      }
      if (!firstReachable) firstReachable = endpoint;
      if (endpoint.isTraeCN) return endpoint;
    } catch (err) {
      options.signal?.throwIfAborted();
      lastError = err;
      if (String(port) === String(configuredPort)) {
        configuredPortError = err;
      }
    }
  }

  options.signal?.throwIfAborted();
  if (firstReachable) return firstReachable;

  const cause = configuredPortError || lastError;
  throw TraeCNAutomationError.connectionFailed(host, configuredPort, cause ? cause.message : 'No CDP endpoint found');
}

function scoreTarget(target, titleKeywords) {
  let score = 0;
  const title = String(target.title || '').toLowerCase();
  const url = String(target.url || '').toLowerCase();

  if (target.type === 'page') {
    score += 10;
  }
  if (classifyWorkspaceTarget(target)) score += 100;

  for (const keyword of titleKeywords) {
    if (title.includes(keyword.toLowerCase())) {
      score += 20;
    }
  }

  if (title.includes('chat') || url.includes('chat')) {
    score += 15;
  }

  if (title.includes('devtools')) {
    score -= 50;
  }

  // Penalize target kinds that are not the IDE workbench, so the IDE
  // wins when both a DiffView and the real editor pane are open.
  // These are the targets where Monaco is not (yet) loaded, or where
  // the workbench is showing an AI dialog / setup wizard instead of
  // the file tree.
  if (title.includes('diffview') || title.includes('diff view')) score -= 80;
  if (title.includes('review')) score -= 40;
  if (title.includes('settings') || title.includes('设置') || title.includes('preferences')) score -= 60;
  if (title.includes('welcome') || title.includes('setup') || title.includes('getting started')) score -= 100;
  if (title.includes('login') || title.includes('登录') || title.includes('signin')) score -= 50;
  if (title.includes('update') || title.includes('安装') || title.includes('install')) score -= 30;
  // Slight bonus for titles that look like a real file tab: e.g.
  // "src/foo.js — myproject" or just "myproject". This pushes the IDE
  // workbench ahead of a generic "Trae CN" / "TraeCNClaw" target.
  if (/[\w/\\]+\.\w+/.test(title) || /^[\w.-]+$/.test(title)) {
    score += 5;
  }

  return score;
}

async function probeTarget(candidate, deadlineAt, configuredTimeout, signal) {
  signal?.throwIfAborted();
  const timeoutMs = Math.min(configuredTimeout, remainingMs(deadlineAt));
  if (!(timeoutMs > 0)) throw new Error('CDP readiness probe timed out');
  const client = new CDPClient(candidate.webSocketDebuggerUrl, {
    handshakeTimeoutMs: timeoutMs,
    commandTimeoutMs: timeoutMs,
    maxPayloadBytes: MAX_CDP_RESPONSE_BYTES,
    closeGraceMs: 250
  });
  let timer;
  try {
    const readiness = await raceAbort(Promise.race([
      (async () => {
        await client.connect();
        signal?.throwIfAborted();
        const check = await client.send('Runtime.evaluate', {
          expression: `
            ({
              mode: (${readWorkspaceMode.toString()})(${JSON.stringify(candidate.workspaceKind)}),
              focused: document.hasFocus(),
              visible: document.visibilityState === 'visible',
              composer: !!document.querySelector('.chat-input-v2-input-box-editable')?.getClientRects().length
            })
          `,
          returnByValue: true
        });
        const value = check?.result?.value;
        if (check?.exceptionDetails || !value || typeof value !== 'object' ||
            !['solo', 'ide', null].includes(value.mode) ||
            !['focused', 'visible', 'composer'].every(key => typeof value[key] === 'boolean')) {
          throw new Error('CDP readiness evaluation did not identify a usable target');
        }
        return value;
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('CDP readiness probe timed out')), timeoutMs);
      })
    ]),signal);
    signal?.throwIfAborted();
    return { candidate, readiness };
  } finally {
    clearTimeout(timer);
    try { await client.close({ force: true, waitForClose: true }); } catch { /* preserve probe outcome */ }
  }
}

async function probeCandidates(candidates, options, deadlineAt) {
  const concurrency = positiveBound(options.maxConcurrentProbes, DEFAULT_PROBE_CONCURRENCY, 16);
  const timeoutMs = positiveBound(options.probeTimeoutMs, DEFAULT_PAGE_PROBE_TIMEOUT_MS, 60000);
  const results = [];
  let next = 0;
  const worker = async () => {
    while (!options.signal?.aborted && next < candidates.length && remainingMs(deadlineAt) > 0) {
      const index = next++;
      const candidate = candidates[index];
      try { results[index] = await probeTarget(candidate, deadlineAt, timeoutMs,options.signal); }
      catch { /* An unavailable page is not a successful readiness observation. */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
  options.signal?.throwIfAborted();
  // A truncated scan is not equivalent to ranking all available candidates.
  return { results: results.filter(Boolean), complete: next === candidates.length };
}

async function discoverTarget(options = {}) {
  options.signal?.throwIfAborted();
  const deadlineAt = discoveryDeadline(options);
  const requestTimeoutMs = positiveBound(options.requestTimeoutMs, CDP_REQUEST_TIMEOUT_MS, 60000);
  const host = getEnvWithFallback('TRAECN_CDP_HOST', 'TRAE_CDP_HOST', runtimeDefault('TRAECN_CDP_HOST'));
  const port = getEnvWithFallback(
    'TRAECN_REMOTE_DEBUGGING_PORT',
    'TRAE_REMOTE_DEBUGGING_PORT',
    runtimeDefault('TRAECN_REMOTE_DEBUGGING_PORT')
  );
  const titleContains = getEnvWithFallback('TRAECN_CDP_TARGET_TITLE_CONTAINS', 'TRAE_CDP_TARGET_TITLE_CONTAINS', 'Trae');
  const urlContains = getEnvWithFallback('TRAECN_CDP_TARGET_URL_CONTAINS', 'TRAE_CDP_TARGET_URL_CONTAINS', '');

  const endpoint = await resolveCDPEndpoint({
    host: options.host || host, port: options.port || port,
    strictPort: options.strictPort, requestTimeoutMs, deadlineAt,signal:options.signal
  });
  const effectiveHost = endpoint.host;
  const effectivePort = endpoint.port;
  if (!endpoint.isTraeCN) {
    throw TraeCNAutomationError.connectionFailed(effectiveHost, effectivePort, 'CDP belongs to a different application');
  }
  const effectiveTitleContains = options.titleContains || titleContains;
  const effectiveUrlContains = options.urlContains || urlContains;

  let targets;
  try {
    targets = await fetchCDPTargets(effectiveHost, effectivePort,
      (endpoint.wsPathByPort && endpoint.wsPathByPort[String(effectivePort)]) || '',
      { timeoutMs: requestTimeoutMs, deadlineAt,signal:options.signal });
  } catch (err) {
    options.signal?.throwIfAborted();
    throw TraeCNAutomationError.connectionFailed(effectiveHost, effectivePort, err.message);
  }

  const titleKeywords = effectiveTitleContains
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);

  titleKeywords.push('trae cn', 'traecn');

  const urlKeywords = effectiveUrlContains
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);

  const pages = targets
    .filter(t => t.type === 'page' && validTargetId(t.id) && t.webSocketDebuggerUrl)
    .map(t => ({
      ...t,
      surface: classifyTargetSurface(t),
      workspaceKind: classifyWorkspaceTarget(t),
      score: scoreTarget(t, titleKeywords)
    }))
    .filter(t => !options.surface || t.workspaceKind === options.surface)
    .filter(t => !urlKeywords.length || urlKeywords.some(k => String(t.url || '').toLowerCase().includes(k.toLowerCase())))
    .sort((a, b) => b.score - a.score);

  const workspaces = pages.filter(t => t.surface === 'workspace');
  const knownWorkspaces = workspaces.filter(t => t.workspaceKind);
  const allowSetup = !options.mode && !options.surface;
  const candidates = knownWorkspaces.length ? knownWorkspaces
    : workspaces.length || !allowSetup ? workspaces
      : pages.filter(t => t.surface === 'setup');

  if (candidates.length > MAX_DISCOVERY_CANDIDATES) {
    throw TraeCNAutomationError.connectionFailed(effectiveHost, effectivePort, 'Too many CDP workspace candidates');
  }
  const probes = await probeCandidates(candidates, options, deadlineAt);

  // The standalone Agent is the current chat surface. A restored, focused
  // workbench must not take precedence over a visible Agent window.
  const visibleAgent = ({ candidate, readiness }) =>
    Number(candidate.workspaceKind === 'agent' && readiness.visible === true);
  const selected = (probes.complete ? probes.results : [])
    .filter(item => !options.mode || item.readiness.mode === options.mode)
    .sort((left, right) => visibleAgent(right) - visibleAgent(left)
      || Number(Boolean(right.readiness.focused)) - Number(Boolean(left.readiness.focused))
      || Number(Boolean(right.readiness.visible)) - Number(Boolean(left.readiness.visible))
      || Number(Boolean(right.readiness.composer)) - Number(Boolean(left.readiness.composer))
      || right.candidate.score - left.candidate.score)[0];
  if (selected) {
    const { candidate, readiness } = selected;
    return {
      ...candidate,
      mode: candidate.surface === 'workspace' ? readiness.mode || null : null,
      cdpVersion: endpoint.version,
      cdpHost: endpoint.host,
      cdpPort: endpoint.port
    };
  }

  throw TraeCNAutomationError.connectionFailed(
    effectiveHost, effectivePort,
    `No matching Trae CN ${options.surface || options.mode || 'workspace or setup'} target found (${probes.complete ? candidates.length + ' candidates probed' : 'discovery deadline elapsed'})`
  );
}

async function connectToTarget(targetInfo, options = {}) {
  options?.signal?.throwIfAborted();
  let wsUrl = targetInfo?.webSocketDebuggerUrl;
  if (!wsUrl) throw new Error('Target has no WebSocket debugger URL');
  if (targetInfo.cdpHost !== undefined || targetInfo.cdpPort !== undefined) {
    wsUrl = normalizeDebuggerURL(wsUrl, targetInfo.cdpHost, targetInfo.cdpPort, targetInfo.id);
    if (!wsUrl) throw new Error('CDP target debugger URL does not belong to the discovered endpoint');
  }
  const deadlineAt = discoveryDeadline(options || {}, DEFAULT_ATTACHMENT_TIMEOUT_MS);
  const handshakeTimeoutMs = Math.min(10000, remainingMs(deadlineAt));
  if (!(handshakeTimeoutMs > 0)) throw TraeCNAutomationError.cdpTimeout('target attachment', 0);
  const client = new CDPClient(wsUrl, { handshakeTimeoutMs });
  try {
    await raceAbort(client.connect(),options?.signal);
    for (const method of ['DOM.enable', 'Runtime.enable']) {
      const timeoutMs = remainingMs(deadlineAt);
      if (!(timeoutMs > 0)) throw TraeCNAutomationError.cdpTimeout(method, 0);
      options?.signal?.throwIfAborted();
      await raceAbort(client.send(method, {}, timeoutMs),options?.signal);
    }
    options?.signal?.throwIfAborted();
    if (!client.isConnected) throw TraeCNAutomationError.cdpDisconnected('target attachment lost');
    return client;
  } catch (error) {
    try { await client.close({ force: true, waitForClose: true }); } catch { /* preserve attachment error */ }
    throw error;
  }
}

module.exports = {
  DEFAULT_DISCOVERY_PORTS,
  classifyTargetSurface,
  classifyWorkspaceTarget,
  describeCDPSurface,
  fetchCDPTargets,
  fetchCDPVersion,
  isTraeCNVersion,
  resolveCDPEndpoint,
  scoreTarget,
  readWorkspaceMode,
  discoverTarget,
  connectToTarget
};
