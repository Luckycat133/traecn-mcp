'use strict';

const { runtimeDefault } = require('../config/runtime-schema');
const net = require('node:net');
const { types, isDeepStrictEqual } = require('node:util');
const { FORBIDDEN_KEYS } = require('./safe-object');
const { isLoopbackHost } = require('./utils');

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
    additionalProperties: { type: 'string', maxLength: 4096 }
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

function freezeTree(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

const DEFAULT_CONFIG = freezeTree(buildDefaultConfig(CONFIG_SCHEMA));
freezeTree(CONFIG_SCHEMA);
Object.freeze(LOG_LEVELS);

class ConfigValidationError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = 'ConfigValidationError';
    this.code = 'CONFIG_VALIDATION_FAILED';
    this.statusCode = 400;
    this.errors = errors;
  }
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const HEADER_NAME = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/;
const SAFE_TOKEN = /^[!-~]*$/;
const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function normalizeConfigInput(input, { crossFields = true } = {}) {
  const errors = [];
  function add(path, message, extra = {}) {
    errors.push({ path: path || 'config', message, ...extra });
  }
  function record(value, schema, path, mapNode) {
    if (!isPlainRecord(value)) {
      add(path, 'Value must be an object');
      return {};
    }
    const output = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const childPath = path ? path + '.' + key : key;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        add(childPath, 'Accessor properties are not configuration values');
        continue;
      }
      const node = mapNode || (Object.hasOwn(schema, key) ? schema[key] : null);
      if (!node) {
        add(childPath, 'Unknown configuration field');
        continue;
      }
      const item = descriptor.value;
      if (!node.type) {
        output[key] = record(item, node, childPath);
      } else if (node.type === 'object') {
        output[key] = record(item, {}, childPath, node.additionalProperties);
      } else if (typeof item !== node.type) {
        add(childPath, 'Value must be a ' + node.type, { current: typeof item });
      } else if (node.type === 'number') {
        if (!Number.isSafeInteger(item)) add(childPath, 'Value must be a finite integer');
        else if (node.min !== undefined && item < node.min || node.max !== undefined && item > node.max) {
          add(childPath, 'Value must be between ' + node.min + ' and ' + node.max, { min: node.min, max: node.max });
        } else output[key] = item;
      } else if (node.type === 'string') {
        if (node.enum && !node.enum.includes(item)) add(childPath, 'Value must be one of: ' + node.enum.join(', '));
        else if (node.maxLength && item.length > node.maxLength) add(childPath, 'Value exceeds ' + node.maxLength + ' characters');
        else if (childPath === 'server.host' && !net.isIP(item) && !HOST_NAME.test(item)) add(childPath, 'Value must be a valid bind host');
        else if (childPath === 'server.authHeader' && !HEADER_NAME.test(item)) add(childPath, 'Value must be a valid HTTP header name');
        else if (childPath === 'server.token' && (!SAFE_TOKEN.test(item) || item.length > 4096)) add(childPath, 'Value must be an HTTP-safe credential (at most 4096 characters)');
        else if ((childPath === 'server.token' || childPath.startsWith('secrets.')) && item === '[REDACTED]') {
          add(childPath, 'A redacted diagnostic placeholder cannot be used as a credential');
        }
        else if (childPath === 'queue.persistencePath' && item.includes('\0')) add(childPath, 'Value must be a valid file path');
        else output[key] = item;
      } else output[key] = item;
    }
    return output;
  }
  const output = record(input, CONFIG_SCHEMA, '');
  if (crossFields) {
    const rate = output.rateLimit;
    if (rate?.maxRequests !== undefined && rate?.windowMs !== undefined &&
        rate.maxRequests / (rate.windowMs / 1000) > 100) {
      add('rateLimit', 'Rate limit exceeds recommended 100 requests/second');
    }
    const server = output.server;
    if (server?.host !== undefined && server?.token !== undefined && !server.token && !isLoopbackHost(server.host)) {
      add('server.token', 'Authentication is required for non-loopback gateway binds');
    }
  }
  if (errors.length) throw new ConfigValidationError('Configuration validation failed', errors);
  return output;
}

function validateConfigObject(input) {
  normalizeConfigInput(input);
  return true;
}

function mergeConfig(base, patch) {
  const output = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    output[key] = isPlainRecord(value) ? { ...output[key], ...structuredClone(value) } : value;
  }
  return output;
}

function configChanges(previous, next) {
  const changes = {};
  for (const key of Object.keys(CONFIG_SCHEMA)) {
    if (!isDeepStrictEqual(previous[key], next[key])) {
      changes[key] = { previous: structuredClone(previous[key]), next: structuredClone(next[key]) };
    }
  }
  return changes;
}

module.exports = {
  LOG_LEVELS, CONFIG_SCHEMA, DEFAULT_CONFIG, ConfigValidationError,
  buildDefaultConfig, validateConfigObject, normalizeConfigInput, mergeConfig, configChanges, isPlainRecord
};
