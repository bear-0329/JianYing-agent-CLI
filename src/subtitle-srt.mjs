// Pure UTF-8 SRT parser, validator, cue normalizer, and serializer.
// Zero external dependencies; strict mode by default (no silent truncation,
// reordering, merging, or XML/HTML tag injection).

import { BlueprintKitError } from './errors.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

const TIMECODE_LINE_RE = /^(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})(?:\s+.*)?$/;
const FORMAT_TAG_RE = /<\/?(?:b|i|u|s|font|span|div|br|script|style|ruby|rt|c|v|lang)\b[^>]*>/i;
const ASS_OVERRIDE_RE = /\{\\[a-zA-Z]+[^}]*\}/;

function parseTimestampParts(hStr, mStr, sStr, msStr, context) {
  const h = Number(hStr);
  const m = Number(mStr);
  const s = Number(sStr);
  const ms = Number(msStr);
  if (!Number.isInteger(h) || h < 0 || !Number.isInteger(m) || m < 0 || m > 59 || !Number.isInteger(s) || s < 0 || s > 59 || !Number.isInteger(ms) || ms < 0 || ms > 999) {
    throw fail('INVALID_SRT_TIMECODE', `Invalid SRT timestamp at line ${context.sourceLine}`, context);
  }
  return (((h * 60 + m) * 60) + s) * 1000 + ms;
}

/** Format non-negative integer milliseconds as HH:MM:SS,mmm (supports >99h). */
export function formatSrtTimestamp(ms) {
  if (!Number.isInteger(ms) || ms < 0) {
    throw fail('INVALID_SRT_TIMECODE', `Timestamp ms must be a non-negative integer (got ${ms})`);
  }
  const totalSec = Math.floor(ms / 1000);
  const remMs = ms % 1000;
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return `${pad2(hours)}:${pad2(min)}:${pad2(sec)},${pad3(remMs)}`;
}

function assertCleanSubtitleText(text, context, { rejectFormatTags = true } = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    throw fail('INVALID_SRT_TEXT', `Subtitle text is empty at cue #${context.cueIndex + 1} (line ${context.sourceLine})`, context);
  }
  if (text.includes('\u0000')) {
    throw fail('INVALID_SRT', `Subtitle text contains NUL byte at cue #${context.cueIndex + 1} (line ${context.sourceLine})`, context);
  }
  if (rejectFormatTags && (FORMAT_TAG_RE.test(text) || ASS_OVERRIDE_RE.test(text))) {
    throw fail('INVALID_SRT_FORMAT_TAG', `Subtitle text contains unsupported format/markup tags at cue #${context.cueIndex + 1} (line ${context.sourceLine}); strip tags before importing`, context);
  }
}

function validateCueSequence(cues, { allowOverlap = false, allowOutOfOrder = false, maxDurationMs = null } = {}) {
  for (let i = 0; i < cues.length; i++) {
    const cur = cues[i];
    if (maxDurationMs !== null && cur.endMs > maxDurationMs) {
      throw fail('SUBTITLE_OUT_OF_BOUNDS', `Subtitle cue #${i + 1} (line ${cur.sourceLine}) ends at ${cur.endMs}ms which exceeds main track duration ${maxDurationMs}ms`, {
        cueIndex: i,
        sourceIndex: cur.sourceIndex,
        sourceLine: cur.sourceLine,
        endMs: cur.endMs,
        maxDurationMs,
      });
    }
    if (i > 0) {
      const prev = cues[i - 1];
      if (!allowOutOfOrder && cur.startMs < prev.startMs) {
        throw fail('SRT_OUT_OF_ORDER', `Subtitle cue #${i + 1} (line ${cur.sourceLine}, start=${cur.startMs}ms) is out of order after cue #${i} (start=${prev.startMs}ms)`, {
          cueIndex: i,
          sourceIndex: cur.sourceIndex,
          sourceLine: cur.sourceLine,
          prevStartMs: prev.startMs,
          startMs: cur.startMs,
        });
      }
      // Half-open [startMs, endMs): cur.startMs === prev.endMs is allowed; cur.startMs < prev.endMs overlaps.
      if (!allowOverlap && cur.startMs < prev.endMs) {
        throw fail('SRT_OVERLAP', `Subtitle cue #${i + 1} (line ${cur.sourceLine}, ${cur.startMs}-${cur.endMs}ms) overlaps with previous cue #${i} (${prev.startMs}-${prev.endMs}ms)`, {
          cueIndex: i,
          sourceIndex: cur.sourceIndex,
          sourceLine: cur.sourceLine,
          prevStartMs: prev.startMs,
          prevEndMs: prev.endMs,
          startMs: cur.startMs,
          endMs: cur.endMs,
        });
      }
    }
  }
}

/**
 * Parse a UTF-8 SRT string into strict half-open millisecond cues.
 * Handles BOM, LF/CRLF/CR, multi-line cues, missing trailing newline, and >1h timestamps.
 */
export function parseSrt(srtText, {
  allowOverlap = false,
  allowOutOfOrder = false,
  allowDuplicateIndex = false,
  rejectFormatTags = true,
  maxDurationMs = null,
} = {}) {
  if (typeof srtText !== 'string') {
    throw fail('INVALID_SRT', 'srtText must be a UTF-8 string');
  }
  if (srtText.includes('\uFFFD')) {
    throw fail('INVALID_SRT_ENCODING', 'srtText contains UTF-8 replacement characters (U+FFFD); check source file encoding');
  }
  const stripped = srtText.charCodeAt(0) === 0xFEFF ? srtText.slice(1) : srtText;
  const rawLines = stripped.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  const cues = [];
  const seenSourceIndices = new Set();
  let lineIdx = 0;

  while (lineIdx < rawLines.length) {
    while (lineIdx < rawLines.length && rawLines[lineIdx].trim() === '') lineIdx++;
    if (lineIdx >= rawLines.length) break;

    const blockStartLine = lineIdx + 1;
    const blockLines = [];
    while (lineIdx < rawLines.length && rawLines[lineIdx].trim() !== '') {
      blockLines.push(rawLines[lineIdx]);
      lineIdx++;
    }

    const cueIndex = cues.length;
    if (blockLines.length < 2) {
      throw fail('INVALID_SRT', `Incomplete SRT cue block at line ${blockStartLine}`, { cueIndex, sourceLine: blockStartLine });
    }

    const indexRaw = blockLines[0].trim();
    if (!/^\d+$/.test(indexRaw)) {
      throw fail('INVALID_SRT', `Invalid SRT sequence number "${indexRaw}" at line ${blockStartLine}`, { cueIndex, sourceLine: blockStartLine });
    }
    const sourceIndex = Number(indexRaw);
    if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 1) {
      throw fail('INVALID_SRT', `SRT sequence number must be a positive integer at line ${blockStartLine}`, { cueIndex, sourceLine: blockStartLine, sourceIndex });
    }
    if (!allowDuplicateIndex && seenSourceIndices.has(sourceIndex)) {
      throw fail('INVALID_SRT_DUPLICATE_INDEX', `Duplicate SRT sequence number ${sourceIndex} at line ${blockStartLine}`, { cueIndex, sourceLine: blockStartLine, sourceIndex });
    }
    seenSourceIndices.add(sourceIndex);

    const timeLine = blockLines[1].trim();
    const timeLineNum = blockStartLine + 1;
    const m = TIMECODE_LINE_RE.exec(timeLine);
    if (!m) {
      throw fail('INVALID_SRT_TIMECODE', `Invalid SRT timecode line "${timeLine}" at line ${timeLineNum}`, { cueIndex, sourceIndex, sourceLine: timeLineNum });
    }
    const startMs = parseTimestampParts(m[1], m[2], m[3], m[4], { cueIndex, sourceIndex, sourceLine: timeLineNum });
    const endMs = parseTimestampParts(m[5], m[6], m[7], m[8], { cueIndex, sourceIndex, sourceLine: timeLineNum });
    if (endMs <= startMs) {
      throw fail('INVALID_SRT_DURATION', `SRT cue #${cueIndex + 1} (line ${timeLineNum}) must have endMs > startMs (got ${startMs} --> ${endMs})`, {
        cueIndex, sourceIndex, sourceLine: timeLineNum, startMs, endMs,
      });
    }

    if (blockLines.length < 3) {
      throw fail('INVALID_SRT_TEXT', `SRT cue #${cueIndex + 1} (line ${blockStartLine}) has no text lines`, { cueIndex, sourceIndex, sourceLine: blockStartLine });
    }
    const text = blockLines.slice(2).join('\n');
    assertCleanSubtitleText(text, { cueIndex, sourceIndex, sourceLine: blockStartLine + 2 }, { rejectFormatTags });

    cues.push({
      index: cueIndex,
      sourceIndex,
      sourceLine: blockStartLine,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      text,
      lineCount: blockLines.length - 2,
    });
  }

  if (cues.length === 0) {
    throw fail('INVALID_SRT', 'SRT input contains no subtitle cues');
  }

  validateCueSequence(cues, { allowOverlap, allowOutOfOrder, maxDurationMs });

  return {
    cues,
    cueCount: cues.length,
    totalDurationMs: cues.reduce((max, c) => Math.max(max, c.endMs), 0),
  };
}

/**
 * Normalize either inline `cues` array or `srtText` (mutually exclusive) into
 * validated half-open millisecond cues.
 */
export function normalizeSubtitleCues({ srtText, cues } = {}, opts = {}) {
  const hasSrt = srtText !== undefined;
  const hasCues = cues !== undefined;
  if (hasSrt === hasCues) {
    throw fail('INVALID_OPERATIONS', 'Exactly one of "srtText" or "cues" must be provided');
  }
  if (hasSrt) return parseSrt(srtText, opts);
  if (!Array.isArray(cues) || cues.length === 0) {
    throw fail('INVALID_OPERATIONS', '"cues" must be a non-empty array');
  }

  const { allowOverlap = false, allowOutOfOrder = false, rejectFormatTags = true, maxDurationMs = null } = opts;
  const normalized = cues.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw fail('INVALID_OPERATIONS', `cues[${i}] must be an object`, { cueIndex: i });
    }
    const startMs = raw.startMs;
    const endMs = raw.endMs !== undefined
      ? raw.endMs
      : (raw.durationMs !== undefined && Number.isInteger(startMs) && Number.isInteger(raw.durationMs) ? startMs + raw.durationMs : undefined);
    if (!Number.isInteger(startMs) || startMs < 0) {
      throw fail('INVALID_SRT_TIMECODE', `cues[${i}].startMs must be a non-negative integer`, { cueIndex: i, sourceLine: i + 1 });
    }
    if (!Number.isInteger(endMs) || endMs <= startMs) {
      throw fail('INVALID_SRT_DURATION', `cues[${i}].endMs must be an integer > startMs (got ${startMs}..${endMs})`, { cueIndex: i, sourceLine: i + 1, startMs, endMs });
    }
    const text = typeof raw.text === 'string' ? raw.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : raw.text;
    assertCleanSubtitleText(text, { cueIndex: i, sourceIndex: raw.sourceIndex ?? (i + 1), sourceLine: raw.sourceLine ?? (i + 1) }, { rejectFormatTags });
    return {
      index: i,
      sourceIndex: Number.isInteger(raw.sourceIndex) ? raw.sourceIndex : (i + 1),
      sourceLine: Number.isInteger(raw.sourceLine) ? raw.sourceLine : (i + 1),
      startMs,
      endMs,
      durationMs: endMs - startMs,
      text,
      lineCount: text.split('\n').length,
    };
  });

  validateCueSequence(normalized, { allowOverlap, allowOutOfOrder, maxDurationMs });

  return {
    cues: normalized,
    cueCount: normalized.length,
    totalDurationMs: normalized.reduce((max, c) => Math.max(max, c.endMs), 0),
  };
}

/** Serialize an ordered list of cues/segments to canonical UTF-8 SRT text. */
export function serializeSrt(cues) {
  if (!Array.isArray(cues)) throw fail('INVALID_SRT', 'cues must be an array');
  const blocks = cues.map((cue, idx) => {
    const startMs = cue.startMs;
    const endMs = cue.endMs !== undefined ? cue.endMs : (Number.isInteger(cue.startMs) && Number.isInteger(cue.durationMs) ? cue.startMs + cue.durationMs : undefined);
    if (!Number.isInteger(startMs) || !Number.isInteger(endMs) || endMs <= startMs) {
      throw fail('INVALID_SRT_DURATION', `Cannot serialize cue #${idx + 1}: invalid interval ${startMs}..${endMs}`);
    }
    const text = String(cue.text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    return `${idx + 1}\n${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}\n${text}`;
  });
  return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}
