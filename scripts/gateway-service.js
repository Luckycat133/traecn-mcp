'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const {
  ServiceError, safeIoCode, ensureOwnedDirectory, verifyOwnedDirectory, assertUnchanged, writePrivateFile,
  cleanupPrivateFile, commitCandidate, removeInstalled, restoreInstalled,
  inspectLock, acquireMutationLock
} = require('./lib/service-files');
const {
  readInstalledConfig, readEnvFile, buildEnvironmentVariables, effectiveEnvironment,
  configuredEndpoint, validateRuntimeConfiguration, createValidatedCandidate
} = require('./lib/service-config');
const {
  LAUNCHCTL, createServiceTools, probeService, summarizeCommand, summarizeProbe, queryListeners
} = require('./lib/service-tools');
const { readLogTail } = require('./lib/service-diagnostics');

// Existing launchd labels and on-disk paths are compatibility identities;
// changing the product's display name must never create a second LaunchAgent.
const LABEL = 'com.traecnclaw.gateway';
const CONFIRM_ATTEMPTS = 10;
const CONFIRM_DELAY_MS = 100;

function servicePaths(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || path.join(__dirname, '..'));
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const uid = options.uid ?? process.getuid?.();
  const agentDir = path.join(homeDir, 'Library', 'LaunchAgents');
  const logDir = path.join(homeDir, 'Library', 'Logs', 'TRAECNclaw');
  const domainTarget = `gui/${uid}`;
  return {
    label: LABEL, repoRoot, homeDir, uid, agentDir, logDir, domainTarget,
    labelTarget: `${domainTarget}/${LABEL}`,
    nodePath: options.nodePath || process.execPath,
    serverPath: path.join(repoRoot, 'src', 'server.js'),
    plistPath: path.join(agentDir, `${LABEL}.plist`),
    lockPath: path.join(agentDir, `.${LABEL}.lock`),
    stdoutLog: path.join(logDir, 'gateway.stdout.log'),
    stderrLog: path.join(logDir, 'gateway.stderr.log')
  };
}

function isRunning(probe) {
  return probe.kind === 'loaded' &&
    (probe.state === 'running' || (probe.state === null && probe.pid !== null));
}

function errorResult(error) {
  if (error instanceof ServiceError) {
    return { code: error.code, error: error.message, ...error.details };
  }
  // Never expose a raw spawn/plutil/fs exception: it may embed environment
  // values, XML text or command arguments.
  return { code: 'SERVICE_OPERATION_FAILED', error: 'Service operation failed.', ioCode: safeIoCode(error) };
}

function createGatewayService(options = {}) {
  const paths = servicePaths(options);
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const tools = options.tools || createServiceTools(paths, options);
  const delay = options.delay || sleep;

  function requirePlatform() {
    if (platform !== 'darwin' || !Number.isSafeInteger(paths.uid) || paths.uid < 1) {
      throw new ServiceError('SERVICE_PLATFORM_UNSUPPORTED', 'LaunchAgent service commands require a non-root macOS user.');
    }
  }

  function base(action) {
    return {
      ok: true,
      action,
      label: LABEL,
      plistPath: paths.plistPath,
      stdoutLog: paths.stdoutLog,
      stderrLog: paths.stderrLog
    };
  }

  async function mutate(operation, { needsLogs = false } = {}) {
    requirePlatform();
    ensureOwnedDirectory(paths.agentDir, paths.uid);
    const release = acquireMutationLock(paths.lockPath, paths.uid);
    let result;
    let failure;
    try {
      if (needsLogs) ensureOwnedDirectory(paths.logDir, paths.uid);
      result = await operation();
    } catch (error) {
      failure = error instanceof ServiceError ? error : new ServiceError('SERVICE_OPERATION_FAILED', 'Service operation failed.', { ioCode: safeIoCode(error) });
    }
    try { release(); }
    catch (error) {
      if (failure instanceof ServiceError) {
        failure.details.lockRelease = errorResult(error);
      } else if (!failure) {
        throw new ServiceError('SERVICE_LOCK_RELEASE_FAILED', 'The operation resolved but its lock could not be safely released.', {
          lockPath: paths.lockPath, operationResult: result
        });
      }
    }
    if (failure) throw failure;
    return result;
  }

  function prepareCandidate(installed) {
    const fileEnv = readEnvFile(paths.repoRoot);
    const jobEnv = buildEnvironmentVariables(installed.env, env, fileEnv);
    const endpoint = validateRuntimeConfiguration(effectiveEnvironment(jobEnv, fileEnv), paths.repoRoot);
    const candidate = createValidatedCandidate(paths, tools, jobEnv);
    return { candidate, endpoint };
  }

  async function confirm(predicate, first = null, attempts = CONFIRM_ATTEMPTS) {
    let probe = first || probeService(paths, tools);
    for (let i = 0; i < attempts && !predicate(probe) && probe.kind !== 'unknown'; i++) {
      await delay(CONFIRM_DELAY_MS);
      probe = probeService(paths, tools);
    }
    return probe;
  }

  function requireKnown(probe) {
    if (probe.kind === 'unknown') {
      throw new ServiceError('SERVICE_STATE_UNKNOWN', 'Could not establish the named LaunchAgent state; no further mutation is safe.', {
        launchctl: summarizeProbe(probe)
      });
    }
  }

  async function stopNamedService(before = probeService(paths, tools)) {
    requireKnown(before);
    if (before.kind === 'absent') return { alreadyStopped: true, bootout: null, probe: before };
    const bootout = tools.run(LAUNCHCTL, ['bootout', paths.labelTarget]);
    // A lost command acknowledgement is not the same as a failed mutation.
    // Only explicit absence of the exact service authorizes the next step.
    let after = probeService(paths, tools);
    if (tools.succeeded(bootout)) after = await confirm(probe => probe.kind === 'absent', after);
    const summary = summarizeCommand(bootout, after.kind === 'absent'
      ? 'Named service absence confirmed.' : 'Service removal was not confirmed.');
    if (after.kind !== 'absent') {
      throw new ServiceError('SERVICE_BOOTOUT_FAILED', 'Could not confirm that the named LaunchAgent stopped.', {
        bootout: summary, launchctl: summarizeProbe(after)
      });
    }
    return { alreadyStopped: false, bootout: summary, probe: after };
  }

  async function activateInstalled() {
    const bootstrap = tools.run(LAUNCHCTL, ['bootstrap', paths.domainTarget, paths.plistPath]);
    const bootstrapSummary = summarizeCommand(bootstrap, tools.succeeded(bootstrap)
      ? 'LaunchAgent bootstrap completed.' : 'LaunchAgent bootstrap failed.');
    if (!tools.succeeded(bootstrap)) {
      throw new ServiceError('SERVICE_BOOTSTRAP_FAILED', 'launchctl did not confirm bootstrap of the candidate service.', {
        bootstrap: bootstrapSummary
      });
    }
    let probe = await confirm(candidate => candidate.kind === 'loaded');
    if (probe.kind !== 'loaded') {
      throw new ServiceError('SERVICE_BOOTSTRAP_UNCONFIRMED', 'The candidate LaunchAgent registration could not be confirmed.', {
        bootstrap: bootstrapSummary, launchctl: summarizeProbe(probe)
      });
    }
    let kickstart = null;
    // RunAtLoad already starts the job. Never use -k: that would interrupt a
    // newly started gateway while it is restoring durable task state.
    if (!isRunning(probe)) {
      const started = tools.run(LAUNCHCTL, ['kickstart', paths.labelTarget]);
      kickstart = summarizeCommand(started, tools.succeeded(started)
        ? 'Requested a start without force-restarting the job.'
        : 'LaunchAgent start request was not acknowledged.');
      probe = await confirm(isRunning);
      if (!isRunning(probe)) {
        throw new ServiceError('SERVICE_START_UNCONFIRMED', 'The newly registered LaunchAgent is not confirmed running.', {
          bootstrap: bootstrapSummary, kickstart, launchctl: summarizeProbe(probe)
        });
      }
    }
    return { bootstrap: bootstrapSummary, kickstart, probe };
  }

  async function rollbackStart(installed, committed, previouslyLoaded) {
    if (committed) {
      // The candidate may have been registered even if bootstrap/kickstart
      // reported failure. Never replace its plist behind a still-loaded job.
      await stopNamedService();
      restoreInstalled(paths.plistPath, installed.snapshot, committed, paths.uid);
    } else {
      // The old job was stopped but replacement never committed. Do not
      // restart an externally edited or different configuration.
      assertUnchanged(paths.plistPath, installed.snapshot, paths.uid);
    }
    let restoredJob = null;
    if (previouslyLoaded) restoredJob = await activateInstalled();
    return {
      ok: true,
      previousPlistRestored: installed.snapshot.exists,
      previouslyLoaded,
      previousServiceRunning: previouslyLoaded ? isRunning(restoredJob.probe) : false
    };
  }

  async function install() {
    return mutate(async () => {
      const installed = readInstalledConfig(paths, tools);
      const { candidate, endpoint } = prepareCandidate(installed);
      let result;
      let failure;
      try {
        commitCandidate(candidate.path, paths.plistPath, installed.snapshot, paths.uid, candidate.snapshot);
        result = { ...base('install'), configuredPort: endpoint.port, serviceRestarted: false };
        return result;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try { cleanupPrivateFile(candidate.path); }
        catch (cleanupError) {
          if (failure instanceof ServiceError) failure.details.cleanupWarning = errorResult(cleanupError);
          else if (result) result.cleanupWarning = errorResult(cleanupError);
        }
      }
    }, { needsLogs: true });
  }

  async function start() {
    return mutate(async () => {
      const installed = readInstalledConfig(paths, tools);
      const { candidate, endpoint } = prepareCandidate(installed);
      let recoveryFile = null;
      let committed = null;
      let previousStopped = false;
      let previouslyLoaded = false;
      let retainRecovery = false;
      let operationResult = null;
      let operationFailure = null;
      try {
        assertUnchanged(paths.plistPath, installed.snapshot, paths.uid);
        const before = probeService(paths, tools);
        requireKnown(before);
        previouslyLoaded = before.kind === 'loaded';
        if (previouslyLoaded && !installed.snapshot.exists) {
          throw new ServiceError('SERVICE_ROLLBACK_UNAVAILABLE', 'A running LaunchAgent has no recoverable installed plist. Stop it explicitly before installing a replacement.');
        }
        // Save the exact old bytes before any bootout/replace. A crash or
        // unconfirmed rollback leaves the private recovery file available.
        // It intentionally does not end in .plist, so launchd cannot load it
        // as another LaunchAgent.
        if (installed.snapshot.exists) {
          recoveryFile = writePrivateFile(paths.agentDir, paths.label + '.recovery',
            installed.snapshot.bytes, { suffix: '.recovery' });
        }
        assertUnchanged(paths.plistPath, installed.snapshot, paths.uid);
        const stopped = await stopNamedService(before);
        previousStopped = previouslyLoaded;
        committed = commitCandidate(candidate.path, paths.plistPath, installed.snapshot, paths.uid, candidate.snapshot);
        assertUnchanged(paths.plistPath, committed, paths.uid);
        const activated = await activateInstalled();
        operationResult = {
          ...base('start'),
          configuredPort: endpoint.port,
          loaded: true,
          running: true,
          gatewayReady: null,
          bootout: stopped.bootout,
          bootstrap: activated.bootstrap,
          kickstart: activated.kickstart,
          launchctl: summarizeProbe(activated.probe)
        };
        return operationResult;
      } catch (error) {
        const failure = error instanceof ServiceError ? error : new ServiceError(
          'SERVICE_START_FAILED', 'The service start operation failed.', { ioCode: safeIoCode(error) }
        );
        if (committed || previousStopped) {
          try {
            failure.details.rollback = await rollbackStart(installed, committed, previouslyLoaded);
          } catch (rollbackError) {
            retainRecovery = Boolean(recoveryFile);
            failure.details.rollback = { ok: false, ...errorResult(rollbackError) };
            if (recoveryFile) failure.details.recoveryFile = recoveryFile;
          }
        } else if (recoveryFile) {
          try { assertUnchanged(paths.plistPath, installed.snapshot, paths.uid); }
          catch {
            retainRecovery = true;
            failure.details.recoveryFile = recoveryFile;
          }
        }
        operationFailure = failure;
        throw failure;
      } finally {
        const cleanupWarnings = [];
        for (const file of [candidate.path, retainRecovery ? null : recoveryFile]) {
          try { cleanupPrivateFile(file); }
          catch (cleanupError) { cleanupWarnings.push(errorResult(cleanupError)); }
        }
        if (cleanupWarnings.length) {
          if (operationFailure) operationFailure.details.cleanupWarnings = cleanupWarnings;
          else if (operationResult) operationResult.cleanupWarnings = cleanupWarnings;
        }
      }
    }, { needsLogs: true });
  }

  async function stop() {
    return mutate(async () => {
      const stopped = await stopNamedService();
      return {
        ...base('stop'), loaded: false, alreadyStopped: stopped.alreadyStopped,
        bootout: stopped.bootout, launchctl: summarizeProbe(stopped.probe)
      };
    });
  }

  async function uninstall() {
    return mutate(async () => {
      // Do not remove an unrelated or unrecognizable user-owned plist.
      const installed = readInstalledConfig(paths, tools, { strictManaged: false, verifyProgram: true });
      const stopped = await stopNamedService();
      try { removeInstalled(paths.plistPath, installed.snapshot, paths.uid); }
      catch (error) {
        if (error instanceof ServiceError) error.details.serviceStopped = true;
        throw error;
      }
      return {
        ...base('uninstall'), loaded: false, plistRemoved: true, alreadyStopped: stopped.alreadyStopped,
        bootout: stopped.bootout, launchctl: summarizeProbe(stopped.probe)
      };
    });
  }

  function status() {
    requirePlatform();
    const issues = [];
    const probe = probeService(paths, tools);
    if (probe.kind === 'unknown') issues.push('SERVICE_STATE_UNKNOWN');
    let endpoint = null;
    let plistExists = null;
    try {
      // A read-only status can describe an installed custom launch job
      // without authorizing overwriting its non-template launchd options.
      verifyOwnedDirectory(paths.agentDir, paths.uid, { allowAbsent: true });
      const installed = readInstalledConfig(paths, tools, { strictManaged: false, verifyProgram: true });
      plistExists = installed.snapshot.exists;
      const fileEnv = readEnvFile(paths.repoRoot);
      // Current shell overrides are for a future install/start; they do not
      // describe the already registered service.
      endpoint = configuredEndpoint(effectiveEnvironment(installed.env, fileEnv), paths.repoRoot);
    } catch (error) {
      try { fs.lstatSync(paths.plistPath); plistExists = true; }
      catch (statError) { if (statError.code === 'ENOENT') plistExists = false; }
      issues.push(errorResult(error).code);
    }

    const listener = endpoint ? queryListeners(tools, { port: endpoint.port })
      : { known: false, records: [], summary: null };
    const owned = probe.pid !== null && isRunning(probe) ? queryListeners(tools, { pid: probe.pid })
      : { known: probe.kind === 'absent' || (probe.kind === 'loaded' && !isRunning(probe)), records: [], summary: null };
    if (endpoint && !listener.known) issues.push('SERVICE_LISTENER_UNKNOWN');
    if (probe.pid !== null && !owned.known) issues.push('SERVICE_OWNED_LISTENER_UNKNOWN');
    const servicePorts = owned.known ? [...new Set(owned.records.map(record => record.port))].sort((a, b) => a - b) : null;
    const listening = listener.known ? listener.records.length > 0 : null;
    let listenerOwnedByGateway = null;
    if (listener.known) {
      if (!listener.records.length || probe.kind === 'absent') listenerOwnedByGateway = false;
      else if (probe.pid !== null) listenerOwnedByGateway = isRunning(probe) && listener.records.some(record => record.pid === probe.pid);
    }
    let stdout, stderr;
    try {
      verifyOwnedDirectory(paths.logDir, paths.uid, { allowAbsent: true });
      stdout = readLogTail(paths.stdoutLog, paths.uid);
      stderr = readLogTail(paths.stderrLog, paths.uid);
    } catch (error) {
      stdout = stderr = { exists: true, unavailable: true, reason: errorResult(error).code };
    }
    let recoveryFiles = [];
    let operationLock = { present: null, state: 'unknown' };
    try {
      if (verifyOwnedDirectory(paths.agentDir, paths.uid, { allowAbsent: true })) {
        operationLock = inspectLock(paths.lockPath, paths.uid);
        recoveryFiles = fs.readdirSync(paths.agentDir, { withFileTypes: true })
          .filter(entry => entry.isFile() && entry.name.startsWith('.' + paths.label + '.recovery.') && entry.name.endsWith('.recovery'))
          .map(entry => path.join(paths.agentDir, entry.name))
          .filter(file => {
            const stat = fs.lstatSync(file);
            return stat.isFile() && stat.uid === paths.uid && !(stat.mode & 0o077);
          }).sort().slice(0, 20);
      } else {
        operationLock = { present: false };
      }
    } catch { /* A missing diagnostic directory must not obscure job state. */ }
    const logSummary = info => {
      const { text: _text, ...details } = info;
      return details;
    };

    return {
      ...base('status'),
      ok: issues.length === 0,
      issues,
      ...(issues.length ? { error: 'One or more service diagnostics could not be confirmed.' } : {}),
      plistExists,
      configuredPort: endpoint?.port ?? null,
      loaded: probe.kind === 'unknown' ? null : probe.kind === 'loaded',
      running: probe.kind === 'unknown' ? null : isRunning(probe),
      listening,
      listenerOwnedByGateway,
      listenerPids: listener.known ? [...new Set(listener.records.map(record => record.pid))] : null,
      serviceListeningPorts: servicePorts,
      configuredPortMismatch: endpoint && servicePorts?.length ? !servicePorts.includes(endpoint.port) : null,
      // Legacy default-port field. New consumers should use configuredPort,
      // listening and listenerOwnedByGateway instead.
      listeningOn8788: endpoint?.port === 8788 ? listening : servicePorts?.includes(8788) ?? null,
      launchctl: summarizeProbe(probe),
      listener: listener.summary,
      serviceListener: owned.summary,
      operationLock,
      recoveryFiles,
      logSummary: { stdout: logSummary(stdout), stderr: logSummary(stderr) },
      ...(stdout.exists && !stdout.unavailable ? { stdoutTail: stdout.text } : {}),
      ...(stderr.exists && !stderr.unavailable ? { stderrTail: stderr.text } : {})
    };
  }

  return { install, start, stop, uninstall, status, paths };
}

function printHelp() {
  console.log(`Usage: node scripts/gateway-service.js <install|start|stop|status|uninstall>

Commands:
  install     Validate and atomically install the launchd plist without starting it
  start       Replace and bootstrap the LaunchAgent with rollback on failure
  stop        Stop the LaunchAgent and confirm its absence
  status      Print registration, listener ownership and bounded safe log summaries
  uninstall   Confirm the LaunchAgent stopped, then remove its plist
`);
}

async function main(argv = process.argv.slice(2)) {
  const command = argv[0] || 'help';
  if (['help', '--help', '-h'].includes(command)) {
    printHelp();
    return;
  }
  try {
    if (!['install', 'start', 'stop', 'status', 'uninstall'].includes(command)) {
      throw new ServiceError('SERVICE_COMMAND_INVALID', 'Unknown service command.');
    }
    const service = createGatewayService();
    const result = await service[command]();
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, command, ...errorResult(error) }, null, 2));
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { LABEL, servicePaths, createGatewayService, main };
