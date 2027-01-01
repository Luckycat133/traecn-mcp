'use strict';

const { spawnSync } = require('node:child_process');

const TOOL_TIMEOUT_MS = 20000;
const TOOL_MAX_BUFFER = 1024 * 1024;
const LAUNCHCTL = '/bin/launchctl';
const PLUTIL = '/usr/bin/plutil';
const LSOF = '/usr/sbin/lsof';

function createServiceTools(paths, { spawn = spawnSync } = {}) {
  // Do not send the shell's credentials or runtime overrides to diagnostic
  // utilities. Absolute tool paths also avoid user-controlled PATH lookups.
  const environment = {
    HOME: paths.homeDir,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LC_ALL: 'C',
    LANG: 'C'
  };
  function run(command, args) {
    if (![LAUNCHCTL, PLUTIL, LSOF].includes(command)) {
      throw new Error('Unsupported service utility');
    }
    const result = spawn(command, args, {
      cwd: paths.repoRoot,
      env: environment,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TOOL_TIMEOUT_MS,
      maxBuffer: TOOL_MAX_BUFFER
    });
    return {
      status: Number.isInteger(result.status) ? result.status : null,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
      signal: result.signal || null,
      errorCode: result.error && typeof result.error.code === 'string' &&
        /^[A-Z][A-Z0-9_]{0,60}$/.test(result.error.code) ? result.error.code
        : result.error ? 'PROCESS_ERROR' : null
    };
  }
  function succeeded(result) {
    return result?.status === 0 && !result.errorCode && !result.signal;
  }
  return { run, succeeded };
}

/**
 * launchctl print is a human diagnostic, not a stable JSON API. Extract only
 * root-owned fields; a nested environment entry cannot impersonate the PID.
 * Never echo the raw diagnostic, which can include complete credentials.
 */
function parseLaunchctlFields(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  let indent = null;
  for (const line of lines) {
    const match = /^([ \t]+)(?:active count|path|type|state|program|pid|last exit code)\s*=/.exec(line);
    if (match) { indent = match[1]; break; }
  }
  const fields = { pid: null, state: null, lastExitCode: null };
  if (indent === null) return fields;
  for (const line of lines) {
    if (!line.startsWith(indent)) continue;
    const content = line.slice(indent.length);
    if (/^[ \t]/.test(content)) continue;
    const pid = /^pid\s*=\s*([1-9]\d*)\s*$/.exec(content);
    if (pid && Number.isSafeInteger(Number(pid[1]))) fields.pid = Number(pid[1]);
    const state = /^state\s*=\s*(running|waiting|not running|spawn scheduled|exited|stopped|starting|stopping)\s*$/.exec(content);
    if (state) fields.state = state[1];
    const exitCode = /^last exit code\s*=\s*(-?\d+)\s*$/.exec(content);
    if (exitCode && Number.isSafeInteger(Number(exitCode[1]))) fields.lastExitCode = Number(exitCode[1]);
  }
  return fields;
}

function isMissingService(result, label) {
  if (!result || result.errorCode || result.signal || result.status === null || result.status === 0) return false;
  const diagnostic = result.stderr + '\n' + result.stdout;
  // Only a clear diagnostic for the named service, not a permission/GUI
  // domain/transport failure, proves absence. Avoid relying on a generic
  // nonzero launchctl exit status.
  if (/permission denied|not permitted|could not find (?:the )?domain|input\/output error/i.test(diagnostic)) return false;
  const lines = diagnostic.split(/\r?\n/).map(line => line.trim());
  return lines.some(line => /^could not find service\b/i.test(line) && line.includes(label)) ||
    ([3, 113].includes(result.status) && lines.some(line => /^could not find (?:the )?specified service\b/i.test(line)));
}

function probeService(paths, tools) {
  const result = tools.run(LAUNCHCTL, ['print', paths.labelTarget]);
  if (tools.succeeded(result) && result.stdout.split(/\r?\n/).some(line =>
    line.trim().startsWith(paths.labelTarget + ' = {'))) {
    const fields = parseLaunchctlFields(result.stdout);
    return { kind: 'loaded', ...fields, result };
  }
  if (isMissingService(result, paths.label)) {
    return { kind: 'absent', pid: null, state: null, lastExitCode: null, result };
  }
  return { kind: 'unknown', pid: null, state: null, lastExitCode: null, result };
}

function summarizeCommand(result, outcome) {
  if (!result) return null;
  return {
    status: result.status,
    stdout: result.status === 0 && !result.errorCode ? outcome || 'Command completed.' : '',
    stderr: result.status !== 0 || result.errorCode ? outcome || 'Command outcome is not confirmed.' : '',
    error: result.errorCode
  };
}

function summarizeProbe(probe) {
  return {
    ...summarizeCommand(probe.result, probe.kind === 'loaded' ? 'LaunchAgent is registered.'
      : probe.kind === 'absent' ? 'Named LaunchAgent is absent.'
        : 'LaunchAgent state could not be confirmed.'),
    state: probe.state,
    pid: probe.pid,
    lastExitCode: probe.lastExitCode
  };
}

function parseListeners(stdout) {
  const listeners = [];
  let pid = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const processId = /^p([1-9]\d*)$/.exec(line);
    if (processId) {
      const value = Number(processId[1]);
      pid = Number.isSafeInteger(value) ? value : null;
      continue;
    }
    if (!pid || !line.startsWith('n')) continue;
    // Numeric lsof endpoint fields end with :port (IPv4, IPv6 or wildcard).
    // Ignore other text; only expose parsed numbers, not arbitrary command
    // names, environment, paths, or hostnames.
    const endpoint = /:(\d{1,5})$/.exec(line.slice(1));
    if (endpoint) {
      const port = Number(endpoint[1]);
      if (port >= 1 && port <= 65535) listeners.push({ pid, port });
    }
  }
  return listeners;
}

function queryListeners(tools, { port = null, pid = null } = {}) {
  if (port === null && pid === null) return { known: false, records: [], summary: null };
  const args = [];
  if (pid !== null) args.push('-a', '-p', String(pid));
  args.push(port === null ? '-iTCP' : '-iTCP:' + port, '-sTCP:LISTEN', '-n', '-P', '-Fpn');
  const result = tools.run(LSOF, args);
  const records = parseListeners(result.stdout).filter(record =>
    (port === null || port === record.port) && (pid === null || pid === record.pid));
  // lsof exit 1 with no output/diagnostic is its normal "no matches"
  // response. Any tool failure or unparseable nonempty result is unknown.
  const known = tools.succeeded(result) ? records.length > 0 || !result.stdout.trim()
    : result.status === 1 && !result.errorCode && !result.signal && !result.stdout.trim() && !result.stderr.trim();
  return {
    known,
    records: known ? records : [],
    summary: {
      ...summarizeCommand(result, known ? 'Listener query completed.' : 'Listener ownership could not be confirmed.'),
      count: known ? records.length : null
    }
  };
}

module.exports = {
  LAUNCHCTL, PLUTIL, LSOF,
  createServiceTools, parseLaunchctlFields, probeService,
  summarizeCommand, summarizeProbe, queryListeners
};
