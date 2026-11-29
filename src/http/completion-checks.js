'use strict';

const fs = require('fs');
const path = require('path');

// Completion requirements are task values, independent of gateway lifecycle.
// Normalization is pure; validation reads the task workspace without mutating it.
function normalizeCompletionChecks(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const checks = source.completionChecks && typeof source.completionChecks === 'object'
    ? source.completionChecks
    : source;
  const requiredFiles = Array.isArray(checks.requiredFiles)
    ? checks.requiredFiles.filter(filePath => typeof filePath === 'string' && filePath.trim()).map(filePath => filePath.trim()).slice(0, 50)
    : [];
  const requiredText = Array.isArray(checks.requiredText)
    ? checks.requiredText.map(item => {
      if (!item || typeof item !== 'object' || typeof item.filePath !== 'string') return null;
      const includes = Array.isArray(item.includes) ? item.includes : [item.includes];
      const normalizedIncludes = includes.filter(value => typeof value === 'string' && value.length > 0).slice(0, 20);
      if (!item.filePath.trim() || normalizedIncludes.length === 0) return null;
      return { filePath: item.filePath.trim(), includes: normalizedIncludes };
    }).filter(Boolean).slice(0, 50)
    : [];
  return { requiredFiles, requiredText };
}

function hasCompletionChecks(checks) {
  return !!checks
    && ((Array.isArray(checks.requiredFiles) && checks.requiredFiles.length > 0)
      || (Array.isArray(checks.requiredText) && checks.requiredText.length > 0));
}

function resolveCompletionCheckPath(task, filePath) {
  if (path.isAbsolute(filePath)) return path.normalize(filePath);
  return path.resolve(task.projectPath || process.cwd(), filePath);
}

function validateCompletionChecks(task) {
  const checks = task?.completionChecks;
  if (!hasCompletionChecks(checks)) return { ok: true, missingFiles: [], missingText: [] };
  const missingFiles = [];
  const missingText = [];

  for (const filePath of checks.requiredFiles || []) {
    const resolved = resolveCompletionCheckPath(task, filePath);
    if (!fs.existsSync(resolved)) missingFiles.push(filePath);
  }

  for (const check of checks.requiredText || []) {
    const resolved = resolveCompletionCheckPath(task, check.filePath);
    let content = '';
    try {
      content = fs.readFileSync(resolved, 'utf8');
    } catch {
      missingText.push({ filePath: check.filePath, includes: check.includes });
      continue;
    }
    const absent = check.includes.filter(value => !content.includes(value));
    if (absent.length > 0) missingText.push({ filePath: check.filePath, includes: absent });
  }

  return { ok: missingFiles.length === 0 && missingText.length === 0, missingFiles, missingText };
}

module.exports = {
  normalizeCompletionChecks,
  hasCompletionChecks,
  resolveCompletionCheckPath,
  validateCompletionChecks
};
