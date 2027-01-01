'use strict';

const { toolDefinitions } = require('./tool-definitions');
const { combineSignals } = require('../../src/client/task-waiter');

const PLUGIN_ID = 'traecnclaw';

function formatResult(result) {
  if (result.error) {
    return `[TraeCN Error] ${result.error}`;
  }

  let output = result.text || 'No response from TraeCN';

  if (result.processText && result.processText !== result.text) {
    output += '\n\n--- Process ---\n' + result.processText;
  }

  if (result.timedOut) {
    output += '\n\n[Warning: Response timed out, result may be incomplete]';
  }

  return output;
}

function resolveClientOptions(config = {}) {
  const options = { ...config };
  if (config.baseUrl === undefined) return options;

  let url;
  try {
    url = new URL(config.baseUrl);
  } catch {
    throw new Error('TraeCN MCP baseUrl must be a valid HTTP gateway origin');
  }
  if (url.protocol !== 'http:' || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('TraeCN MCP baseUrl must be an HTTP gateway origin without credentials, a path, query, or fragment');
  }
  options.host = url.hostname.replace(/^\[|\]$/g, '');
  options.port = Number(url.port || 80);
  return options;
}

function toToolResult(result) {
  return {
    content: [{
      type: 'text',
      text: typeof result === 'string' ? result : JSON.stringify(result, null, 2)
    }],
    details: result
  };
}

function register(openClaw) {
  const clientOptions = resolveClientOptions(openClaw.pluginConfig || {});
  if (typeof openClaw.registerTool === 'function') {
    for (const tool of toolDefinitions) {
      openClaw.registerTool({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        handler: tool.handler,
        async execute(_toolCallId, params, signal) {
          if (signal) signal.throwIfAborted();
          try {
            const requestSignal = combineSignals(clientOptions.signal, signal);
            const context = requestSignal ? { ...clientOptions, signal: requestSignal } : clientOptions;
            const result = await tool.handler(params || {}, context);
            requestSignal?.throwIfAborted();
            return toToolResult(result);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              content: [{ type: 'text', text: `[TraeCN Error] ${message}` }],
              isError: true
            };
          }
        }
      });
    }
  }

  // registerSlashCommand was removed in OpenClaw 2026.4
  // Slash commands are handled via openclaw.plugin.json
  console.log(`[TraeCN MCP] Registered ${toolDefinitions.length} tools`);
}

const pluginEntry = {
  id: PLUGIN_ID,
  name: 'TraeCN MCP adapter',
  description: 'Delegate IDE tasks from OpenClaw to the local TraeCN MCP gateway.',
  register
};

module.exports = {
  ...pluginEntry,
  default: pluginEntry,
  PLUGIN_ID,
  toolDefinitions,
  formatResult,
  resolveClientOptions,
  toToolResult
};
