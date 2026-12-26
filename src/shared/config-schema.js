'use strict';

const { runtimeDefault } = require('../config/runtime-schema');

const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'];

const CONFIG_SCHEMA = {
  logLevel: {
    type: 'string',
    enum: LOG_LEVELS,
    default: 'info',
    description: 'Log level for the application'
  },
  rateLimit: {
    windowMs: {
      type: 'number',
      min: 1000,
      max: 600000,
      default: 60000,
      description: 'Rate limit window in milliseconds'
    },
    maxRequests: {
      type: 'number',
      min: 1,
      max: 10000,
      default: 60,
      description: 'Maximum requests per window'
    }
  },
  timeout: {
    request: {
      type: 'number',
      min: 5000,
      max: 600000,
      default: 120000,
      description: 'HTTP request timeout in milliseconds'
    },
    response: {
      type: 'number',
      min: 1000,
      max: 3600000,
      default: Number(runtimeDefault('TRAECN_RESPONSE_TIMEOUT_MS')),
      description: 'Response collection timeout in milliseconds'
    }
  },
  cors: {
    allowedOrigins: {
      type: 'string',
      default: '',
      description: 'Comma-separated list of allowed origins, or empty for all'
    },
    enabled: {
      type: 'boolean',
      default: true,
      description: 'Enable CORS support'
    }
  },
  server: {
    host: {
      type: 'string',
      default: runtimeDefault('TRAECN_GATEWAY_HOST'),
      description: 'Gateway server listen host'
    },
    port: {
      type: 'number',
      min: 1024,
      max: 65535,
      default: Number(runtimeDefault('TRAECN_GATEWAY_PORT')),
      description: 'Gateway server listen port'
    },
    token: {
      type: 'string',
      default: runtimeDefault('TRAECN_GATEWAY_TOKEN'),
      description: 'API authentication token'
    },
    authHeader: {
      type: 'string',
      default: 'Authorization',
      description: 'Authentication HTTP header name'
    }
  },
  traeControl: {
    autoStart: {
      type: 'boolean',
      default: runtimeDefault('TRAECN_AUTO_START_TRAE') === '1',
      description: 'Whether to auto-start the Trae process'
    },
    recoveryCooldownMs: {
      type: 'number',
      min: 5000,
      max: 300000,
      default: 30000,
      description: 'Trae recovery cooldown in milliseconds'
    },
    recoveryWaitMs: {
      type: 'number',
      min: 10000,
      max: 600000,
      default: 60000,
      description: 'Trae recovery wait timeout in milliseconds'
    }
  },
  autoRecover: {
    enabled: {
      type: 'boolean',
      default: false,
      description: 'Enable automatic CDP recovery'
    },
    probeIntervalMs: {
      type: 'number',
      min: 5000,
      max: 300000,
      default: 30000,
      description: 'Health probe interval in milliseconds'
    },
    maxRecoveries: {
      type: 'number',
      min: 1,
      max: 20,
      default: 5,
      description: 'Maximum recovery attempts'
    },
    probeTimeoutMs: {
      type: 'number',
      min: 1000,
      max: 30000,
      default: 5000,
      description: 'Health probe timeout in milliseconds'
    }
  },
  queue: {
    flickerGraceMs: {
      type: 'number',
      min: 10000,
      max: 300000,
      default: 45000,
      description: 'Queue status flicker grace period in milliseconds'
    },
    persistencePath: {
      type: 'string',
      default: '',
      description: 'Queue persistence file path (empty = OS default)'
    }
  },
  features: {
    debugEndpoints: {
      type: 'boolean',
      default: false,
      description: 'Enable debug endpoints'
    },
    mockBridge: {
      type: 'boolean',
      default: false,
      description: 'Enable mock bridge mode'
    },
    enforceOperationConfirmation: {
      type: 'boolean',
      default: false,
      description: 'Enforce operation confirmation'
    }
  },
  plugins: {
    type: 'object',
    default: {},
    description: 'Plugin enable/disable settings',
    additionalProperties: {
      type: 'boolean'
    }
  },
  secrets: {
    type: 'object',
    default: {},
    description: 'Sensitive values (API keys, tokens). Always encrypted at rest when a passphrase is configured.',
    additionalProperties: { type: 'string' }
  }
};

function buildDefaultConfig(schema) {
  const config = {};
  for (const [key, node] of Object.entries(schema)) {
    if (Object.prototype.hasOwnProperty.call(node, 'default')) {
      const value = node.default;
      config[key] = (value !== null && typeof value === 'object')
        ? JSON.parse(JSON.stringify(value))
        : value;
    } else {
      config[key] = buildDefaultConfig(node);
    }
  }
  return config;
}

const DEFAULT_CONFIG = buildDefaultConfig(CONFIG_SCHEMA);

class ConfigValidationError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = 'ConfigValidationError';
    this.errors = errors;
  }
}

function validateConfigObject(config) {
  const errors = [];

  if (config.logLevel !== undefined) {
    if (typeof config.logLevel !== 'string' || !LOG_LEVELS.includes(config.logLevel)) {
      errors.push({
        path: 'logLevel',
        message: `Value must be one of: ${LOG_LEVELS.join(', ')}`,
        current: config.logLevel
      });
    }
  }

  if (config.rateLimit !== undefined && typeof config.rateLimit === 'object') {
    if (config.rateLimit.windowMs !== undefined) {
      if (typeof config.rateLimit.windowMs !== 'number') {
        errors.push({ path: 'rateLimit.windowMs', message: 'Value must be a number', current: typeof config.rateLimit.windowMs });
      } else if (config.rateLimit.windowMs < 1000) {
        errors.push({ path: 'rateLimit.windowMs', message: 'Value must be >= 1000', current: config.rateLimit.windowMs, min: 1000 });
      } else if (config.rateLimit.windowMs > 600000) {
        errors.push({ path: 'rateLimit.windowMs', message: 'Value must be <= 600000', current: config.rateLimit.windowMs, max: 600000 });
      }
    }
    if (config.rateLimit.maxRequests !== undefined) {
      if (typeof config.rateLimit.maxRequests !== 'number') {
        errors.push({ path: 'rateLimit.maxRequests', message: 'Value must be a number', current: typeof config.rateLimit.maxRequests });
      } else if (config.rateLimit.maxRequests < 1) {
        errors.push({ path: 'rateLimit.maxRequests', message: 'Value must be >= 1', current: config.rateLimit.maxRequests, min: 1 });
      } else if (config.rateLimit.maxRequests > 10000) {
        errors.push({ path: 'rateLimit.maxRequests', message: 'Value must be <= 10000', current: config.rateLimit.maxRequests, max: 10000 });
      }
    }
  }

  if (config.timeout !== undefined && typeof config.timeout === 'object') {
    if (config.timeout.request !== undefined) {
      if (typeof config.timeout.request !== 'number') {
        errors.push({ path: 'timeout.request', message: 'Value must be a number', current: typeof config.timeout.request });
      } else if (config.timeout.request < 5000) {
        errors.push({ path: 'timeout.request', message: 'Value must be >= 5000', current: config.timeout.request, min: 5000 });
      } else if (config.timeout.request > 600000) {
        errors.push({ path: 'timeout.request', message: 'Value must be <= 600000', current: config.timeout.request, max: 600000 });
      }
    }
    if (config.timeout.response !== undefined) {
      if (typeof config.timeout.response !== 'number') {
        errors.push({ path: 'timeout.response', message: 'Value must be a number', current: typeof config.timeout.response });
      } else if (config.timeout.response < 1000) {
        errors.push({ path: 'timeout.response', message: 'Value must be >= 1000', current: config.timeout.response, min: 1000 });
      } else if (config.timeout.response > CONFIG_SCHEMA.timeout.response.max) {
        errors.push({
          path: 'timeout.response',
          message: `Value must be <= ${CONFIG_SCHEMA.timeout.response.max}`,
          current: config.timeout.response,
          max: CONFIG_SCHEMA.timeout.response.max
        });
      }
    }
  }

  if (config.cors !== undefined && typeof config.cors === 'object') {
    if (config.cors.enabled !== undefined && typeof config.cors.enabled !== 'boolean') {
      errors.push({ path: 'cors.enabled', message: 'Value must be a boolean', current: typeof config.cors.enabled });
    }
  }

  if (config.plugins !== undefined && typeof config.plugins === 'object') {
    for (const [pluginKey, pluginValue] of Object.entries(config.plugins)) {
      if (typeof pluginValue !== 'boolean') {
        errors.push({
          path: `plugins.${pluginKey}`,
          message: 'Plugin value must be a boolean',
          current: typeof pluginValue
        });
      }
    }
  }

  if (config.secrets !== undefined) {
    if (config.secrets === null || typeof config.secrets !== 'object' || Array.isArray(config.secrets)) {
      errors.push({
        path: 'secrets',
        message: 'secrets must be an object',
        current: typeof config.secrets
      });
    } else {
      for (const [secretKey, secretValue] of Object.entries(config.secrets)) {
        if (typeof secretValue !== 'string') {
          errors.push({
            path: `secrets.${secretKey}`,
            message: 'Secret value must be a string',
            current: typeof secretValue
          });
        } else if (secretValue.length > 4096) {
          errors.push({
            path: `secrets.${secretKey}`,
            message: 'Secret value exceeds 4096 characters',
            current: secretValue.length
          });
        }
      }
    }
  }

  if (config.server !== undefined && typeof config.server === 'object') {
    if (config.server.port !== undefined) {
      if (typeof config.server.port !== 'number') {
        errors.push({ path: 'server.port', message: 'Value must be a number', current: typeof config.server.port });
      } else if (config.server.port < 1024) {
        errors.push({ path: 'server.port', message: 'Value must be >= 1024', current: config.server.port, min: 1024 });
      } else if (config.server.port > 65535) {
        errors.push({ path: 'server.port', message: 'Value must be <= 65535', current: config.server.port, max: 65535 });
      }
    }
  }

  if (config.traeControl !== undefined && typeof config.traeControl === 'object') {
    if (config.traeControl.autoStart !== undefined && typeof config.traeControl.autoStart !== 'boolean') {
      errors.push({ path: 'traeControl.autoStart', message: 'Value must be a boolean', current: typeof config.traeControl.autoStart });
    }
    if (config.traeControl.recoveryCooldownMs !== undefined) {
      if (typeof config.traeControl.recoveryCooldownMs !== 'number') {
        errors.push({ path: 'traeControl.recoveryCooldownMs', message: 'Value must be a number' });
      } else if (config.traeControl.recoveryCooldownMs < 5000 || config.traeControl.recoveryCooldownMs > 300000) {
        errors.push({ path: 'traeControl.recoveryCooldownMs', message: 'Value must be between 5000 and 300000', current: config.traeControl.recoveryCooldownMs });
      }
    }
    if (config.traeControl.recoveryWaitMs !== undefined) {
      if (typeof config.traeControl.recoveryWaitMs !== 'number') {
        errors.push({ path: 'traeControl.recoveryWaitMs', message: 'Value must be a number' });
      } else if (config.traeControl.recoveryWaitMs < 10000 || config.traeControl.recoveryWaitMs > 600000) {
        errors.push({ path: 'traeControl.recoveryWaitMs', message: 'Value must be between 10000 and 600000', current: config.traeControl.recoveryWaitMs });
      }
    }
  }

  if (config.autoRecover !== undefined && typeof config.autoRecover === 'object') {
    if (config.autoRecover.enabled !== undefined && typeof config.autoRecover.enabled !== 'boolean') {
      errors.push({ path: 'autoRecover.enabled', message: 'Value must be a boolean' });
    }
    if (config.autoRecover.probeIntervalMs !== undefined) {
      if (typeof config.autoRecover.probeIntervalMs !== 'number' || config.autoRecover.probeIntervalMs < 5000 || config.autoRecover.probeIntervalMs > 300000) {
        errors.push({ path: 'autoRecover.probeIntervalMs', message: 'Value must be a number between 5000 and 300000' });
      }
    }
    if (config.autoRecover.maxRecoveries !== undefined) {
      if (typeof config.autoRecover.maxRecoveries !== 'number' || config.autoRecover.maxRecoveries < 1 || config.autoRecover.maxRecoveries > 20) {
        errors.push({ path: 'autoRecover.maxRecoveries', message: 'Value must be a number between 1 and 20' });
      }
    }
    if (config.autoRecover.probeTimeoutMs !== undefined) {
      if (typeof config.autoRecover.probeTimeoutMs !== 'number' || config.autoRecover.probeTimeoutMs < 1000 || config.autoRecover.probeTimeoutMs > 30000) {
        errors.push({ path: 'autoRecover.probeTimeoutMs', message: 'Value must be a number between 1000 and 30000' });
      }
    }
  }

  if (config.queue !== undefined && typeof config.queue === 'object') {
    if (config.queue.flickerGraceMs !== undefined) {
      if (typeof config.queue.flickerGraceMs !== 'number' || config.queue.flickerGraceMs < 10000 || config.queue.flickerGraceMs > 300000) {
        errors.push({ path: 'queue.flickerGraceMs', message: 'Value must be a number between 10000 and 300000' });
      }
    }
  }

  if (config.features !== undefined && typeof config.features === 'object') {
    for (const [featKey, featValue] of Object.entries(config.features)) {
      if (typeof featValue !== 'boolean') {
        errors.push({ path: `features.${featKey}`, message: 'Feature flag must be a boolean' });
      }
    }
  }

  if (config.rateLimit?.maxRequests && config.rateLimit?.windowMs) {
    const requestsPerSecond = config.rateLimit.maxRequests / (config.rateLimit.windowMs / 1000);
    if (requestsPerSecond > 100) {
      errors.push({
        path: 'rateLimit',
        message: 'Rate limit exceeds recommended 100 requests/second',
        current: requestsPerSecond
      });
    }
  }

  if (errors.length > 0) {
    throw new ConfigValidationError('Configuration validation failed', errors);
  }

  return true;
}

module.exports = {
  LOG_LEVELS,
  CONFIG_SCHEMA,
  DEFAULT_CONFIG,
  ConfigValidationError,
  buildDefaultConfig,
  validateConfigObject
};
