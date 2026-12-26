'use strict';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeObjectKey(key) {
  return typeof key === 'string' && !FORBIDDEN_KEYS.has(key);
}

function sanitizeUntrustedObject(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 20) return {};
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUntrustedObject(item, depth + 1));
  }
  const clean = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!isSafeObjectKey(key)) continue;
    const prop = Object.getOwnPropertyDescriptor(value, key);
    if (!prop || !Object.prototype.propertyIsEnumerable.call(value, key)) continue;
    clean[key] = sanitizeUntrustedObject(prop.value, depth + 1);
  }
  return clean;
}

function mergeSafeObject(defaults, parsed) {
  const merged = { ...defaults };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return merged;
  }
  for (const key of Object.keys(parsed)) {
    if (!isSafeObjectKey(key)) continue;
    merged[key] = parsed[key];
  }
  return merged;
}

module.exports = {
  FORBIDDEN_KEYS,
  isSafeObjectKey,
  sanitizeUntrustedObject,
  mergeSafeObject
};
