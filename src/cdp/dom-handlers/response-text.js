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

// Keep the established collapsed-text extraction for control comparisons.
// It is not a presentation transform: it deliberately loses formatting.
function legacyExtractFinalAssistantResultText(text) {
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

function legacyCompactAssistantResultText(text) {
  const value = legacyExtractFinalAssistantResultText(text);
  if (!value) return '';
  return value
    .replace(/^(Agent|Assistant)\s*(Thought|思考过程)\s*/i, '')
    .replace(/^(Agent|Assistant)\s+/i, '')
    .replace(/\s*(任务完成|Task completed)\s*$/i, '')
    .trim();
}

// Presentation recognizes explicit legacy UI envelopes, not arbitrary report
// length or words such as "tool", "thought", and "finished" in user content.
const ACTIVITY_LINE = /^(?:正在思考…|思考中…|Generating…|Thinking…)$/i;
const ROLE_LINE = /^(?:Agent|Assistant)$/i;
const THOUGHT_HEADER = /^(?:思考过程|Thought)(?:[ \t]*[:：][ \t]*|[ \t]*$)/i;
const ROLE_THOUGHT = /^(?:Agent|Assistant)[ \t]+(?:Thought|思考过程)(?:[ \t]*[:：][ \t]*|[ \t]+|$)/i;
const FINAL_LINE = /^(?:#{1,6}[ \t]+)?(?:完成总结(?:[ \t]*[:：].*|[ \t]*$)|(?:TRAECNclaw[ \t]+)?Code[ \t]+Review[ \t]*[—-][ \t]*Findings[ \t]+First\b|Findings[ \t]*\(ordered[ \t]+by[ \t]+severity\)|1\.[ \t]+Findings\b|Findings[ \t]*[:：]|(?:Thought)?Bug[ \t]+found\b|Likely[ \t]+bug[ \t]*[:：])/i;
const COMPLETION_LINE = /^(?:任务完成|Task completed)$/i;

function presentationLines(value) {
  const lines = [];
  let fence = null;
  for (const match of value.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    if (!match[0].length) break;
    const raw = match[1];
    const trimmed = raw.trim();
    const fenceMatch = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    let protectedLine = !!fence || /^(?: {4}|\t| {0,3}>)/.test(raw);
    if (fenceMatch) {
      const run = fenceMatch[1];
      if (!fence) {
        fence = { char: run[0], length: run.length };
        protectedLine = true;
      } else if (run[0] === fence.char && run.length >= fence.length && !fenceMatch[2].trim()) {
        fence = null;
      }
    }
    lines.push({ raw, trimmed, start: match.index, end: match.index + match[0].length, protectedLine });
  }
  return lines;
}

function assistantPresentation(value, options = {}) {
  const lines = presentationLines(value);
  const firstIndex = lines.findIndex(line => line.trimmed);
  if (firstIndex < 0) return { bodyStart: 0, finalStart: null, envelope: false };
  const first = lines[firstIndex];
  if (first.protectedLine) return { bodyStart: 0, finalStart: null, envelope: false };

  let envelope = false;
  let transcript = false;
  let bodyStart = first.start;
  let firstBody = firstIndex;

  // A standalone role is a legacy wrapper only with a recognizable following
  // process or final heading. "Agent configuration" is ordinary content.
  if (ROLE_LINE.test(first.trimmed)) {
    const nextIndex = lines.findIndex((line, index) => index > firstIndex && line.trimmed);
    const next = lines[nextIndex];
    if (next && !next.protectedLine && (THOUGHT_HEADER.test(next.trimmed) || FINAL_LINE.test(next.trimmed))) {
      envelope = true;
      transcript = true;
      firstBody = nextIndex;
      bodyStart = next.start;
    }
  }
  const header = lines[firstBody];
  const thought = !header.protectedLine && (ROLE_THOUGHT.exec(header.raw.trimStart()) || THOUGHT_HEADER.exec(header.raw.trimStart()));
  if (thought) {
    envelope = true;
    transcript = true;
    bodyStart = header.start + (header.raw.length - header.raw.trimStart().length) + thought[0].length;
  }

  // Some older Solo adapters flatten the exact UI labels into a single
  // line ("Thought ... ThoughtBug found"). Keep that narrowly identified
  // format, without interpreting arbitrary inline report phrases as markers.
  if (lines.length === 1 && !first.raw.includes('`') && !first.raw.includes('~')) {
    const fused = /(?:^|[ \t])Thought(Bug[ \t]+found(?=[ \t]*(?:\(|[:：])))/i.exec(value);
    if (fused && /\bThought[ \t]+/i.test(value.slice(0, fused.index))) {
      return { bodyStart, finalStart: fused.index + fused[0].indexOf(fused[1]), envelope: true };
    }
  }

  let finalStart = null;
  if (transcript) {
    for (const line of lines) {
      if (line.start < bodyStart || line.protectedLine) continue;
      if (FINAL_LINE.test(line.trimmed)) {
        const fused = /^Thought(?=Bug[ \t]+found\b)/i.exec(line.trimmed);
        finalStart = line.start + (line.raw.length - line.raw.trimStart().length) + (fused ? fused[0].length : 0);
        break;
      }
    }
  }

  // An observed completed legacy Solo row may be the flattened form of
  // the role/body/completion badge. Require both edges and the existing
  // completion observation; a general answer beginning with Agent isn't it.
  if (!envelope && options.legacyCompletedEnvelope === true && lines.length === 1) {
    const role = /^(?:Agent|Assistant)[ \t]+/i.exec(value);
    if (role && /(?:[ \t]+|[。.!?])(?:任务完成|Task completed)[ \t]*$/i.test(value)) {
      envelope = true;
      bodyStart = role[0].length;
    }
  }

  // Exact activity-only header lines are chrome; inline words are not.
  if (!envelope && ACTIVITY_LINE.test(first.trimmed)) {
    envelope = true;
    bodyStart = first.end;
  }
  return { bodyStart, finalStart, envelope };
}

function extractFinalAssistantResultText(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  const { finalStart } = assistantPresentation(value);
  return finalStart === null ? value : value.slice(finalStart).trim();
}

function cleanAssistantResultText(text, options = {}) {
  const value = String(text || '').trim();
  if (!value) return '';
  const { bodyStart, finalStart, envelope } = assistantPresentation(value, options);
  if (!envelope) return value;
  let output = value.slice(finalStart ?? bodyStart).trim();
  const lines = presentationLines(output);
  const last = lines.at(-1);
  if (last && !last.protectedLine && COMPLETION_LINE.test(last.trimmed)) {
    output = output.slice(0, last.start).trimEnd();
  } else if (!/[\r\n]/.test(value)) {
    // The old flat wrapper appends its completion badge on the same line.
    output = output.replace(/(?:[ \t]+|(?<=[。.!?]))(?:任务完成|Task completed)[ \t]*$/i, '').trimEnd();
  }
  return output;
}

// Historical data sometimes contains a whole empty-workbench snapshot.
// Recognize its actual chrome labels as a complete fragment, not an answer
// which merely discusses or quotes a welcome sentence.
function isLegacyWorkbenchPlaceholder(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return /^(?:新任务(?: +任务 +\d+)?(?: +Agent)?|Agent) +一切就绪[，,]只等你动手[。.]? *资源管理器(?: +文件)?$/i.test(value) ||
    /^新任务(?: +任务 +\d+)?(?: +Agent)? +资源管理器(?: +文件)?$/i.test(value);
}

module.exports = { hasCompletionMarker, chooseReviewGateAction, FINAL_ASSISTANT_RESULT_MARKERS, compileGuardedRegExp, getNormalizedGlobalRegex, findLastMarkerIndex, extractFinalAssistantResultText, cleanAssistantResultText, legacyCompactAssistantResultText, isLegacyWorkbenchPlaceholder };
