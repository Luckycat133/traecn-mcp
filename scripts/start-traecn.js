'use strict';

const { findTraeCNBinary, isTraeCNRunning, startTraeCN, getQuickstartConfig } = require('../src/config/quickstart');
const { getEnvWithFallback } = require('../src/shared/utils');

async function main() {
  const args = process.argv.slice(2);
  const forceNew = args.includes('--force-new');
  const useExistingProfile = args.includes('--use-existing-profile');
  const useIsolatedProfile = args.includes('--use-isolated-profile');
  const filteredArgs = args.filter(arg => !['--force-new', '--use-existing-profile', '--use-isolated-profile'].includes(arg));
  const projectPath = filteredArgs[0] || getEnvWithFallback('TRAECN_PROJECT_PATH', 'TRAE_PROJECT_PATH', '');

  if (isTraeCNRunning() && !forceNew) {
    console.log('[TraeCN MCP] TraeCN is already running.');
    console.log('[TraeCN MCP] If CDP is unavailable, run: npm run start:traecn -- --force-new');
    return;
  }

  const binPath = findTraeCNBinary();
  if (!binPath) {
    console.error('[TraeCN MCP] TraeCN binary not found. Set TRAECN_BIN environment variable.');
    process.exit(1);
  }

  try {
    const quickstart = getQuickstartConfig();
    const resolvedIsolatedProfile = useExistingProfile
      ? false
      : (useIsolatedProfile ? true : quickstart.useIsolatedProfile);
    const result = await startTraeCN({
      binPath,
      projectPath,
      newInstance: forceNew || resolvedIsolatedProfile,
      useIsolatedProfile: resolvedIsolatedProfile
    });
    console.log(`[TraeCN MCP] TraeCN started (PID: ${result.pid})`);
    if (useExistingProfile) {
      console.log('[TraeCN MCP] Reused the existing Trae CN profile (no isolated user-data-dir).');
    }
    if (useIsolatedProfile) {
      console.log('[TraeCN MCP] Started with an isolated Trae CN profile.');
    }
    if (projectPath) {
      console.log(`[TraeCN MCP] Project: ${projectPath}`);
    }

    if (result.cdpReady) {
      console.log(`[TraeCN MCP] CDP remote debugging is available on port ${result.remotePort}.`);
      if (forceNew) {
        console.log('[TraeCN MCP] Started a new TraeCN instance for remote debugging.');
      }
    } else {
      console.error(`[TraeCN MCP] TraeCN launched, but CDP remote debugging did NOT come up on port ${result.remotePort}.`);
      if (result.launchError) {
        console.error('[TraeCN MCP] Trae CN launch output (root cause):');
        console.error(result.launchError);
      }
      console.error('[TraeCN MCP] The running Trae CN build is not forwarding --remote-debugging-port.');
      console.error(`[TraeCN MCP] The skill requires a TraeCN instance with CDP on ${result.remotePort} before it can expose traecn_* tools.`);
      console.error('[TraeCN MCP] Verify Trae CN is the expected build and that no other process holds the port.');
      process.exit(1);
    }
  } catch (err) {
    console.error(`[TraeCN MCP] Failed to start TraeCN: ${err.message}`);
    process.exit(1);
  }
}

main();
