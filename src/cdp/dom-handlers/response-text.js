'use strict';

function hasCompletionMarker(text) {
  if (!text) return false;
  const markers = [
    '任务完成',
    'Task completed',
    '已完成',
    '完成',
    'Done.',
    'All done',
    'finished',
    'finalized'
  ];
  return markers.some(m => text.includes(m));
}

function chooseReviewGateAction(state = {}) {
  if (state.modelError === true) return 'revert_all';
  const text = String(state.taskText || state.responseText || '').replace(/\s+/g, ' ').trim();
  const fatalFailure = [
    /\bfatal(?: error)?\b/i,
    /repository (?:is |may be )?corrupt(?:ed|ion)/i,
    /permission denied.{0,120}(?:writ|modif|apply)/i,
    /(?:could not|unable to) apply (?:the )?changes safely/i,
    /无法安全(?:应用|写入|保留)(?:这些)?(?:更改|修改)/i,
    /仓库(?:可能)?(?:已)?损坏/i
  ].some(pattern => pattern.test(text));
  return fatalFailure ? 'revert_all' : 'keep_all';
}

const FINAL_ASSISTANT_RESULT_MARKERS = [
  /(^|\n)[ \t]*完成总结(?=[ \t]*(?:[:：]|\n|$))/,
  /TRAECNclaw\s+Code\s+Review\s*[—-]\s*Findings\s+First/i,
  /Code\s+Review\s*[—-]\s*Findings\s+First/i,
  /(^|\n)\s*Findings\s*\(ordered\s+by\s+severity\)/i,
  /(^|\n)\s*1\.\s+Findings\b/i,
  /(^|\n)\s*Findings\s*[:：]/i,
  /(?:Thought\s*)?Bug\s+found\s*(?:\(|[:：]|\b)/i,
  /\bLikely\s+bug\s*[:：]/i
];

const MARKER_REGEX_CACHE_MAX = 256;
const _markerRegexCache = new Map();

const MAX_REGEX_PATTERN_LENGTH = 512;

function compileGuardedRegExp(pattern, flags = '', cache = null, cacheMax = 256) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_REGEX_PATTERN_LENGTH) return null;
  const normalizedFlags = typeof flags === 'string' ? flags : '';
  const cacheKey = cache ? `${normalizedFlags}\0${pattern}` : null;
  if (cache && cache.has(cacheKey)) {
    const cached = cache.get(cacheKey);
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return cached;
  }
  let compiled;
  try {
    compiled = new RegExp(pattern, normalizedFlags);
  } catch {
    if (normalizedFlags.includes('g')) {
      const dedupedFlags = `${normalizedFlags.replace(/g/g, '')}g`;
      try {
        compiled = new RegExp(pattern, dedupedFlags);
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }
  if (!compiled) return null;
  if (cache) {
    if (cache.size >= cacheMax) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
    cache.set(cacheKey, compiled);
  }
  return compiled;
}

function getNormalizedGlobalRegex(pattern) {
  if (!pattern || typeof pattern.source !== 'string') return null;
  const sourceFlags = typeof pattern.flags === 'string' ? pattern.flags : '';
  const flags = sourceFlags.includes('g') ? sourceFlags : `${sourceFlags}g`;
  const compiled = compileGuardedRegExp(pattern.source, flags, _markerRegexCache, MARKER_REGEX_CACHE_MAX);
  if (!compiled) return null;
  compiled.lastIndex = 0;
  return compiled;
}

function findLastMarkerIndex(value, pattern) {
  if (!pattern || typeof pattern.source !== 'string') return -1;
  const globalPattern = getNormalizedGlobalRegex(pattern);
  if (!globalPattern) {
    return value.lastIndexOf(pattern.source);
  }
  let lastIndex = -1;
  let match;
  while ((match = globalPattern.exec(value)) !== null) {
    lastIndex = match.index;
    if (match[0] && match[0].startsWith('\n')) {
      lastIndex += 1;
    }
    const bugFoundOffset = match[0] ? match[0].search(/Bug\s+found/i) : -1;
    if (bugFoundOffset > 0) {
      lastIndex += bugFoundOffset;
    }
    if (match[0] === '') {
      globalPattern.lastIndex += 1;
    }
  }
  return lastIndex;
}

function extractFinalAssistantResultText(text) {
  const value = String(text || '').trim();
  if (!value) return '';

  const lower = value.toLowerCase();
  const hasProcessTranscript = (
    value.length > 1000 ||
    value.includes('调用技能') ||
    value.includes('思考过程') ||
    value.includes('任务完成') ||
    lower.includes('thought') ||
    lower.includes('tool') ||
    lower.includes('review complete')
  );
  if (!hasProcessTranscript) return value;

  let markerIndex = -1;
  for (const marker of FINAL_ASSISTANT_RESULT_MARKERS) {
    const foundIndex = findLastMarkerIndex(value, marker);
    if (foundIndex < 0) continue;
    if (markerIndex < 0 || foundIndex > markerIndex + 80) {
      markerIndex = foundIndex;
    } else if (foundIndex >= markerIndex) {
      markerIndex = Math.min(markerIndex, foundIndex);
    }
  }

  if (markerIndex > 0) {
    return value.slice(markerIndex).trim();
  }
  return value;
}

function cleanAssistantResultText(text) {
  const value = extractFinalAssistantResultText(text);
  if (!value) return '';
  return value
    .replace(/^(Agent|Assistant)\s*(Thought|思考过程)\s*/i, '')
    .replace(/^(Agent|Assistant)\s+/i, '')
    .replace(/\s*(任务完成|Task completed)\s*$/i, '')
    .trim();
}

module.exports = { hasCompletionMarker, chooseReviewGateAction, FINAL_ASSISTANT_RESULT_MARKERS, compileGuardedRegExp, getNormalizedGlobalRegex, findLastMarkerIndex, extractFinalAssistantResultText, cleanAssistantResultText };
