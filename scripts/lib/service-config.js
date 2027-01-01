'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const {
  RUNTIME_ENV_SCHEMA, readRuntimeEnv, runtimeDefault
} = require('../../src/config/runtime-schema');
const { parseEnv } = require('../../src/config/env');
const { isLoopbackHost } = require('../../src/shared/utils');
const { isSafeObjectKey } = require('../../src/shared/safe-object');
const { DEFAULT_CONFIG, mergeConfig, normalizeConfigInput } = require('../../src/shared/config-schema');
const { loadConfigFile, applyEnvOverridesToConfig } = require('../../src/shared/config-persistence');
const {
  ServiceError, MAX_CONFIG_BYTES, readSnapshot, snapshotsEqual, writePrivateFile, cleanupPrivateFile
} = require('./service-files');

const MANAGED_PLIST_KEYS = new Set([
  'Label', 'ProgramArguments', 'WorkingDirectory', 'RunAtLoad', 'KeepAlive',
  'StandardOutPath', 'StandardErrorPath', 'ProcessType', 'EnvironmentVariables'
]);
const SAFETY_DEFAULTS = Object.freeze({
  TRAECN_ENABLE_MOCK_BRIDGE: '0',
  TRAECN_AUTO_START_TRAE: '0',
  TRAECN_AUTO_RECOVER: '0',
  TRAECN_AUTO_CHECK_IN: '0',
  TRAECN_TRAE_RECOVERY_NEW_INSTANCE: '0',
  TRAECN_QUICKSTART_PROFILE_MODE: 'existing',
  TRAECN_REMOTE_DEBUGGING_PORT: runtimeDefault('TRAECN_REMOTE_DEBUGGING_PORT'),
  TRAECN_RESPONSE_TIMEOUT_MS: runtimeDefault('TRAECN_RESPONSE_TIMEOUT_MS')
});
const SAFETY_FLAGS = new Set([
  'TRAECN_ENABLE_MOCK_BRIDGE', 'TRAECN_AUTO_START_TRAE', 'TRAECN_AUTO_RECOVER',
  'TRAECN_AUTO_CHECK_IN', 'TRAECN_TRAE_RECOVERY_NEW_INSTANCE',
  'TRAECN_QUICKSTART_USE_ISOLATED_PROFILE'
]);

function validEnvironmentKey(key) {
  return typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && isSafeObjectKey(key);
}

function permittedShellKey(key) {
  return key === 'HOST' || key === 'PORT' || key.startsWith('TRAECN_') || key.startsWith('TRAE_');
}

function validXmlString(value) {
  if (typeof value !== 'string') return false;
  // XML 1.0 forbids NUL, most C0 controls, and lone surrogate code points.
  for (const character of value) {
    const code = character.codePointAt(0);
    if (!(code === 9 || code === 10 || code === 13 ||
      (code >= 32 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff))) return false;
  }
  return true;
}

function escapeXml(value) {
  const text = String(value);
  if (!validXmlString(text)) {
    throw new ServiceError('SERVICE_XML_INVALID', 'A service configuration value contains characters invalid in a plist.');
  }
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    // XML normalizes literal CR; its numeric entity preserves the value.
    .replace(/\r/g, '&#13;');
}

function validateEnvironment(input, { shellOnly = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ServiceError('SERVICE_ENV_INVALID', 'The installed EnvironmentVariables entry is not a dictionary.');
  }
  const env = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    if (shellOnly && !permittedShellKey(key)) continue;
    if (value === undefined && shellOnly) continue;
    if (!validEnvironmentKey(key) || !validXmlString(value)) {
      // Do not put a malformed key or value (which may itself contain a
      // credential) into a diagnostic.
      throw new ServiceError('SERVICE_ENV_INVALID', 'A service environment key or value is invalid.');
    }
    env[key] = value;
  }
  return env;
}

function parsePlistFile(file, tools) {
  const result = tools.run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]);
  if (!tools.succeeded(result)) {
    throw new ServiceError('SERVICE_PLIST_INVALID', 'The service plist could not be decoded.', {
      commandStatus: result.status
    });
  }
  try {
    const parsed = JSON.parse(result.stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a dictionary');
    return parsed;
  } catch {
    throw new ServiceError('SERVICE_PLIST_INVALID', 'The service plist could not be decoded as a dictionary.');
  }
}

function validateInstalledObject(parsed, label, { strictManaged = true, verifyProgram = strictManaged } = {}) {
  if (parsed.Label !== label) {
    throw new ServiceError('SERVICE_PLIST_FOREIGN', 'The installed plist does not belong to the expected service label.');
  }
  if (strictManaged) {
    for (const key of Object.keys(parsed)) {
      if (!MANAGED_PLIST_KEYS.has(key)) {
        // A customized LaunchAgent is user-owned configuration. Never drop
        // unknown launchd options simply because the template can't represent them.
        throw new ServiceError('SERVICE_PLIST_CUSTOMIZED', 'The installed plist contains unmanaged launchd settings; refusing to replace them.');
      }
    }
  }
  if (verifyProgram) {
    const args = parsed.ProgramArguments;
    if (!Array.isArray(args) || args.length !== 2 ||
      !args.every(item => typeof item === 'string' && path.isAbsolute(item)) ||
      !/^node(?:[.-]?\d+(?:\.\d+)*)?$/.test(path.basename(args[0])) ||
      !args[1].endsWith('/src/server.js') ||
      parsed.WorkingDirectory !== path.dirname(path.dirname(args[1]))) {
      throw new ServiceError('SERVICE_PLIST_FOREIGN', 'The installed job is not a recoverable TraeCN gateway launch configuration.');
    }
  }
  return validateEnvironment(Object.hasOwn(parsed, 'EnvironmentVariables') ? parsed.EnvironmentVariables : {});
}

function readInstalledConfig(paths, tools, { strictManaged = true, verifyProgram = strictManaged } = {}) {
  const snapshot = readSnapshot(paths.plistPath, { uid: paths.uid });
  if (!snapshot.exists) return { snapshot, env: Object.create(null) };
  // Decode a private immutable copy, not a user-editable live path. plutil's
  // JSON output includes environment values and is never shown to the caller.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traecn-service-decode-'));
  let copy;
  try {
    fs.chmodSync(tempDir, 0o700);
    copy = writePrivateFile(tempDir, paths.label + '.decode', snapshot.bytes);
    const parsed = parsePlistFile(copy, tools);
    return { snapshot, env: validateInstalledObject(parsed, paths.label, { strictManaged, verifyProgram }), parsed };
  } finally {
    cleanupPrivateFile(copy);
    fs.rmdirSync(tempDir);
  }
}

function readEnvFile(repoRoot) {
  const file = path.join(repoRoot, '.env');
  const snapshot = readSnapshot(file, { followSymlink: true, requireOwner: false });
  if (!snapshot.exists) return Object.create(null);
  return validateEnvironment(parseEnv(snapshot.bytes.toString('utf8')), { shellOnly: true });
}

/**
 * Installed values survive reinstall/restart. Within a particular source,
 * canonical names precede aliases; an explicit shell alias outranks a
 * previously installed canonical value of that same setting. Keep arbitrary
 * prior user-configured environment keys, but never copy unrelated ambient
 * shell variables into the job.
 */
function environmentFamilies(...sources) {
  const families = new Map();
  const claimed = new Set();
  for (const [canonical, spec] of Object.entries(RUNTIME_ENV_SCHEMA)) {
    const names = [canonical, ...spec.aliases];
    families.set(canonical, names);
    for (const name of names) claimed.add(name);
  }
  // Existing legacy selector, persistence, logging and recovery variables
  // outside the small canonical runtime schema follow the same prefix pair.
  for (const source of sources) {
    for (const name of Object.keys(source)) {
      if (claimed.has(name) || !/^(TRAECN_|TRAE_)/.test(name)) continue;
      const suffix = name.replace(/^(?:TRAECN_|TRAE_)/, '');
      const canonical = 'TRAECN_' + suffix, legacy = 'TRAE_' + suffix;
      if (claimed.has(canonical) || claimed.has(legacy)) continue;
      families.set(canonical, [canonical, legacy]);
      claimed.add(canonical); claimed.add(legacy);
    }
  }
  for (const name of [...Object.keys(SAFETY_DEFAULTS), ...SAFETY_FLAGS]) {
    if (!families.has(name)) families.set(name, [name, name.replace(/^TRAECN_/, 'TRAE_')]);
  }
  return families;
}

function selectedValue(source, names) {
  for (const name of names) {
    if (Object.hasOwn(source, name)) return { name, value: source[name] };
  }
  return null;
}

function defaultForFamily(canonical) {
  if (Object.hasOwn(SAFETY_DEFAULTS, canonical)) return SAFETY_DEFAULTS[canonical];
  if (SAFETY_FLAGS.has(canonical)) return '0';
  if (Object.hasOwn(RUNTIME_ENV_SCHEMA, canonical)) return runtimeDefault(canonical);
  return '';
}

function buildEnvironmentVariables(existing, shell, file) {
  const explicit = validateEnvironment(shell, { shellOnly: true });
  const previous = validateEnvironment(existing);
  const env = Object.assign(Object.create(null), previous, explicit);
  const families = environmentFamilies(previous, explicit, file);

  for (const [canonical, names] of families) {
    const chosen = selectedValue(explicit, names) || selectedValue(previous, names);
    const fileChoice = selectedValue(file, names);
    if (chosen) {
      if (chosen.value === '') {
        // A deliberate clear cannot fall through to an old alias or the
        // repository .env. Safety booleans clear to zero, not a truthy
        // empty-string interpretation in legacy config code.
        for (const key of names) env[key] = '';
        env[canonical] = defaultForFamily(canonical);
      } else {
        env[canonical] = chosen.value;
        // Keep an explicitly installed alias interoperable, but synchronize
        // overridden family members so old CDP aliases cannot probe another
        // port or mask a new operator setting.
        for (const key of names.slice(1)) {
          if (Object.hasOwn(env, key) || Object.hasOwn(file, key) ||
              canonical === 'TRAECN_REMOTE_DEBUGGING_PORT') env[key] = chosen.value;
        }
      }
    } else if (Object.hasOwn(SAFETY_DEFAULTS, canonical)) {
      // These settings have historically been pinned in the LaunchAgent.
      // On first installation respect the repository .env instead of
      // overwriting it with unrelated built-in defaults.
      env[canonical] = fileChoice?.value || defaultForFamily(canonical);
      if (canonical === 'TRAECN_REMOTE_DEBUGGING_PORT') {
        for (const key of names.slice(1)) env[key] = env[canonical];
      }
    } else if (SAFETY_FLAGS.has(canonical) && fileChoice?.value === '') {
      env[canonical] = '0';
    }
  }

  const effective = Object.assign(Object.create(null), file, env);
  // A previous installation explicitly chose whether to isolate the profile.
  // Only derive this flag when no operator or .env value has been supplied.
  const profileFlags = ['TRAECN_QUICKSTART_USE_ISOLATED_PROFILE', 'TRAE_QUICKSTART_USE_ISOLATED_PROFILE'];
  if (!selectedValue(effective, profileFlags)) {
    const profile = readRuntimeEnv('TRAECN_QUICKSTART_PROFILE_MODE', effective).trim().toLowerCase();
    env[profileFlags[0]] = profile === 'isolated' ? '1' : '0';
  }
  return env;
}

function effectiveEnvironment(env, file) {
  return Object.assign(Object.create(null), file, env);
}

function parsePort(value, label) {
  if (!/^\d+$/.test(String(value)) || !Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 65535) {
    throw new ServiceError('SERVICE_PORT_INVALID', `${label} must be an integer from 1 to 65535.`);
  }
  return Number(value);
}

function effectiveGatewayConfig(effective, repoRoot) {
  try {
    const file = effective.TRAECN_CONFIG_FILE
      ? loadConfigFile(path.resolve(repoRoot || process.cwd(), effective.TRAECN_CONFIG_FILE),
        effective.TRAECN_CONFIG_ENCRYPTION_KEY || effective.TRAE_CONFIG_ENCRYPTION_KEY || '')
      : null;
    const config = mergeConfig(DEFAULT_CONFIG, file || {});
    applyEnvOverridesToConfig(config, effective, { strict: true });
    return normalizeConfigInput(config);
  } catch (error) {
    const issues = Array.isArray(error?.errors) ? error.errors : [];
    const fields = new Set(issues.map(issue => issue.path));
    // Retain the service CLI's field-specific diagnostics while letting the
    // shared runtime validator decide which effective values are admissible.
    if (fields.has('server.host')) {
      throw new ServiceError('SERVICE_HOST_INVALID', 'The configured gateway bind host is invalid.');
    }
    if (fields.has('server.port')) {
      throw new ServiceError('SERVICE_PORT_INVALID', 'Gateway port must be an integer from 1 to 65535.');
    }
    if (fields.has('timeout.response')) {
      throw new ServiceError('SERVICE_TIMEOUT_INVALID', 'Response timeout must be a positive supported integer in milliseconds.');
    }
    const invalidFlag = [
      ['traeControl.autoStart', 'TRAECN_AUTO_START_TRAE'],
      ['autoRecover.enabled', 'TRAECN_AUTO_RECOVER'],
      ['features.mockBridge', 'TRAECN_ENABLE_MOCK_BRIDGE']
    ].find(([field]) => fields.has(field))?.[1];
    if (invalidFlag) {
      throw new ServiceError('SERVICE_FLAG_INVALID', 'Service safety flags must be 0 or 1.', { flag: invalidFlag });
    }
    if (issues.some(issue => issue.path === 'server.token' &&
        issue.message === 'Authentication is required for non-loopback gateway binds')) {
      throw new ServiceError('SERVICE_AUTH_REQUIRED', 'A non-loopback gateway requires configured authentication before service activation.');
    }
    throw new ServiceError('SERVICE_AUTH_CONFIG_INVALID', 'Could not validate the effective gateway configuration.');
  }
}

function endpointFromConfig(config) {
  const host = config.server.host;
  if (typeof host !== 'string' || !host || /\s/.test(host) ||
    (!net.isIP(host) && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(host))) {
    throw new ServiceError('SERVICE_HOST_INVALID', 'The configured gateway bind host is invalid.');
  }
  return { host, port: parsePort(config.server.port, 'Gateway port') };
}

function configuredEndpoint(effective, repoRoot) {
  return endpointFromConfig(effectiveGatewayConfig(effective, repoRoot));
}

function validateRuntimeConfiguration(effective, repoRoot) {
  // Validate exactly the file + nonempty environment snapshot that the
  // gateway will admit, before replacing or stopping an installed job.
  const config = effectiveGatewayConfig(effective, repoRoot);
  const endpoint = endpointFromConfig(config);
  parsePort(readRuntimeEnv('TRAECN_REMOTE_DEBUGGING_PORT', effective), 'CDP port');
  const responseTimeout = readRuntimeEnv('TRAECN_RESPONSE_TIMEOUT_MS', effective);
  if (!/^\d+$/.test(responseTimeout) || !Number.isSafeInteger(Number(responseTimeout)) || Number(responseTimeout) <= 0) {
    throw new ServiceError('SERVICE_TIMEOUT_INVALID', 'Response timeout must be a positive integer in milliseconds.');
  }
  for (const flag of SAFETY_FLAGS) {
    const value = effective[flag];
    if (value !== undefined && value !== '' && value !== '0' && value !== '1') {
      throw new ServiceError('SERVICE_FLAG_INVALID', 'Service safety flags must be 0 or 1.', { flag });
    }
  }
  const profile = readRuntimeEnv('TRAECN_QUICKSTART_PROFILE_MODE', effective).trim().toLowerCase();
  if (!['existing', 'isolated'].includes(profile)) {
    throw new ServiceError('SERVICE_PROFILE_INVALID', 'The service profile must be existing or isolated.');
  }
  if (!isLoopbackHost(endpoint.host) && !config.server.token) {
    throw new ServiceError('SERVICE_AUTH_REQUIRED', 'A non-loopback gateway requires configured authentication before service activation.');
  }
  return endpoint;
}

function renderPlist(paths, env) {
  const pairs = Object.entries(validateEnvironment(env)).sort(([a], [b]) => a.localeCompare(b));
  const envEntries = pairs.map(([key, value]) =>
    `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>\n`
  ).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(paths.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(paths.nodePath)}</string>
    <string>${escapeXml(paths.serverPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(paths.repoRoot)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(paths.stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(paths.stderrLog)}</string>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}  </dict>
</dict>
</plist>
`;
}

function createValidatedCandidate(paths, tools, env) {
  const bytes = Buffer.from(renderPlist(paths, env));
  if (bytes.length > MAX_CONFIG_BYTES) {
    throw new ServiceError('SERVICE_FILE_TOO_LARGE', 'The generated service configuration exceeds the supported size.');
  }
  const candidate = writePrivateFile(paths.agentDir, paths.label + '.candidate', bytes);
  try {
    const before = readSnapshot(candidate, { uid: paths.uid });
    const lint = tools.run('/usr/bin/plutil', ['-lint', candidate]);
    if (!tools.succeeded(lint)) {
      throw new ServiceError('SERVICE_PLIST_LINT_FAILED', 'The candidate plist failed validation; the installed plist was not replaced.', {
        commandStatus: lint.status
      });
    }
    const decoded = parsePlistFile(candidate, tools);
    const roundTrip = validateInstalledObject(decoded, paths.label);
    const original = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
    const recovered = Object.entries(roundTrip).sort(([a], [b]) => a.localeCompare(b));
    if (JSON.stringify(original) !== JSON.stringify(recovered) ||
      decoded.ProgramArguments[0] !== paths.nodePath || decoded.ProgramArguments[1] !== paths.serverPath) {
      throw new ServiceError('SERVICE_PLIST_ROUNDTRIP_FAILED', 'The candidate plist did not preserve its configured environment.');
    }
    const snapshot = readSnapshot(candidate, { uid: paths.uid });
    if (!snapshotsEqual(before, snapshot) || !snapshot.bytes.equals(bytes)) {
      throw new ServiceError('SERVICE_PLIST_CANDIDATE_CHANGED', 'The private plist candidate changed during validation.');
    }
    return { path: candidate, snapshot };
  } catch (error) {
    cleanupPrivateFile(candidate);
    throw error;
  }
}

module.exports = {
  validateEnvironment, readInstalledConfig, readEnvFile, buildEnvironmentVariables,
  effectiveEnvironment, configuredEndpoint, validateRuntimeConfiguration, renderPlist,
  createValidatedCandidate
};
