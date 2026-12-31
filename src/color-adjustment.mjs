// Pure XML parser, validator, span-preserving mutator, and differ for native
// JianYing <adjust> (basic color grading) and nested <hsl> nodes. Zero I/O.

import { BlueprintKitError } from './errors.mjs';
import { escapeXmlAttrValue, parseXmlElementTree } from './draft-xml.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

export const ADJUST_SIGNED_FIELDS = Object.freeze([
  'black',
  'brightness',
  'color_temperature',
  'contrast',
  'highlight',
  'hue',
  'light_sensation',
  'natural_saturation',
  'saturation',
  'shadow',
  'vignetting',
  'white',
]);

export const ADJUST_UNSIGNED_FIELDS = Object.freeze([
  'clarity',
  'fade',
  'particle',
  'sharpening',
]);

export const ALL_ADJUST_FIELDS = Object.freeze([
  ...ADJUST_SIGNED_FIELDS,
  ...ADJUST_UNSIGNED_FIELDS,
]);

export const HSL_COLORS = Object.freeze([
  'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'magenta',
]);

export const ADJUST_FIELD_RANGES = Object.freeze(Object.fromEntries([
  ...ADJUST_SIGNED_FIELDS.map((k) => [k, { min: -50, max: 50 }]),
  ...ADJUST_UNSIGNED_FIELDS.map((k) => [k, { min: 0, max: 100 }]),
]));

function parseFiniteNum(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function formatNum(v) {
  if (Number.isInteger(v)) return String(v);
  return String(Math.round(v * 1e6) / 1e6);
}

/**
 * Validate a patch object mapping adjust field names -> numeric panel values.
 * Explicitly rejects `exposure` (no verified XML mapping in JianYing schema).
 */
export function validateAdjustPatch(patch, { label = 'patch' } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw fail('INVALID_OPERATIONS', `${label} must be a non-empty object`);
  }
  const entries = Object.entries(patch);
  if (entries.length === 0) {
    throw fail('INVALID_OPERATIONS', `${label} must specify at least one adjust field`);
  }
  const normalized = {};
  for (const [key, val] of entries) {
    if (key === 'exposure') {
      throw fail('UNSUPPORTED_ADJUST_FIELD', 'Independent "exposure" field has no verified mapping in JianYing <adjust> schema; do not substitute brightness or light_sensation automatically', { field: key });
    }
    const range = ADJUST_FIELD_RANGES[key];
    if (!range) {
      throw fail('INVALID_OPERATIONS', `Unknown adjust field "${key}" in ${label}; supported: ${ALL_ADJUST_FIELDS.join(', ')}`, { field: key });
    }
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw fail('INVALID_OPERATIONS', `${label}.${key} must be a finite number (got ${JSON.stringify(val)})`, { field: key });
    }
    if (val < range.min || val > range.max) {
      throw fail('ADJUST_VALUE_OUT_OF_RANGE', `${label}.${key} (${val}) must be within [${range.min}, ${range.max}]`, { field: key, value: val, min: range.min, max: range.max });
    }
    normalized[key] = Object.is(val, -0) ? 0 : val;
  }
  return normalized;
}

/** Validate an explicit non-empty unique array of adjust field names. */
export function validateAdjustFieldList(fields, { label = 'fields' } = {}) {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw fail('INVALID_OPERATIONS', `${label} must be a non-empty array of adjust field names`);
  }
  const seen = new Set();
  const out = [];
  for (const f of fields) {
    if (typeof f !== 'string' || !f.trim()) {
      throw fail('INVALID_OPERATIONS', `${label} entries must be non-empty strings`);
    }
    const k = f.trim();
    if (k === 'exposure') {
      throw fail('UNSUPPORTED_ADJUST_FIELD', 'Independent "exposure" field has no verified mapping in JianYing <adjust> schema', { field: k });
    }
    if (!ADJUST_FIELD_RANGES[k]) {
      throw fail('INVALID_OPERATIONS', `Unknown adjust field "${k}" in ${label}; supported: ${ALL_ADJUST_FIELDS.join(', ')}`, { field: k });
    }
    if (seen.has(k)) {
      throw fail('INVALID_OPERATIONS', `${label} contains duplicate field "${k}"`, { field: k });
    }
    seen.add(k);
    out.push(k);
  }
  return out;
}

/**
 * Extract structured <adjust> + nested <hsl> metadata from a parsed XML segment node.
 * Distinguishes explicit attributes, defaultable fields, unknown attributes, and editability.
 */
export function extractAdjustFromNode(node, { readOnlyHost = false } = {}) {
  const adjustNodes = (node.children || []).filter((c) => c.tag === 'adjust');
  if (adjustNodes.length === 0) {
    return {
      present: false,
      explicit: {},
      unknownAttrs: {},
      hsl: [],
      hasKeyframes: false,
      editable: !readOnlyHost,
      ...(readOnlyHost ? { editRejectionReason: 'parent <adjustment> is read-only' } : {}),
    };
  }
  if (adjustNodes.length > 1) {
    return {
      present: true,
      explicit: {},
      unknownAttrs: {},
      hsl: [],
      hasKeyframes: false,
      editable: false,
      editRejectionReason: `segment has multiple (${adjustNodes.length}) <adjust> nodes`,
    };
  }
  const adj = adjustNodes[0];
  const explicit = {};
  const unknownAttrs = {};
  for (const [k, v] of Object.entries(adj.attrs || {})) {
    if (ADJUST_FIELD_RANGES[k]) {
      const n = parseFiniteNum(v);
      explicit[k] = n !== null ? n : v;
    } else {
      unknownAttrs[k] = v;
    }
  }
  const hsl = (adj.children || [])
    .filter((c) => c.tag === 'hsl')
    .map((h) => ({
      color: h.attrs.color ?? null,
      hue: parseFiniteNum(h.attrs.hue),
      saturation: parseFiniteNum(h.attrs.saturation),
      lightness: parseFiniteNum(h.attrs.lightness),
      rawAttrs: { ...h.attrs },
    }));
  const hasKeyframes = (adj.children || []).some((c) => c.tag === 'keyframes');
  const hasUnknownChild = (adj.children || []).some((c) => c.tag !== 'hsl' && c.tag !== 'keyframes');
  let editable = !readOnlyHost;
  let editRejectionReason = null;
  if (readOnlyHost) editRejectionReason = 'parent <adjustment> is read-only';
  else if (hasKeyframes) { editable = false; editRejectionReason = '<adjust> contains <keyframes>'; }
  else if (hasUnknownChild) { editable = false; editRejectionReason = '<adjust> contains unrecognized child node(s)'; }

  return {
    present: true,
    explicit,
    unknownAttrs,
    hsl,
    hasKeyframes,
    editable,
    ...(editRejectionReason ? { editRejectionReason } : {}),
  };
}

/**
 * Apply span-preserving <adjust> attribute mutations to blueprint XML.
 * Each mutation: { hostXmlId, patch: { [field]: number } }
 * - Preserves existing <hsl>, unknown attributes, sibling <filter>/<effect>/<transition>.
 * - Writing 0 writes explicit attr="0" (never deletes <adjust> containing <hsl>).
 * - Rejects <adjustment> (read-only) and keyframed <adjust>.
 */
export function applyAdjustXmlMutations(xml, mutations) {
  if (typeof xml !== 'string' || !xml) throw fail('DRAFT_XML_INVALID', 'xml must be a non-empty string');
  if (!Array.isArray(mutations) || mutations.length === 0) return { xml, appliedCount: 0 };

  const doc = parseXmlElementTree(xml);
  const draftEl = doc.children.find((c) => c.tag === 'draft');
  if (!draftEl) throw fail('DRAFT_XML_INVALID', 'Missing <draft> root element');

  const nodeById = new Map();
  for (const container of draftEl.children) {
    if (container.tag !== 'main' && container.tag !== 'multi') continue;
    for (const child of container.children) {
      if (child.attrs?.id) nodeById.set(child.attrs.id, child);
    }
  }

  const edits = [];
  for (const mut of mutations) {
    const node = nodeById.get(mut.hostXmlId);
    if (!node) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `Segment id="${mut.hostXmlId}" not found in blueprint XML`, { hostXmlId: mut.hostXmlId });
    }
    if (node.tag === 'adjustment') {
      throw fail('READONLY_ADJUSTMENT', 'Standalone <adjustment> segments are read-only and cannot be modified', { hostXmlId: mut.hostXmlId });
    }
    if (node.tag !== 'video' && node.tag !== 'image') {
      throw fail('UNSUPPORTED_ADJUST_TARGET', `<adjust> is only supported on <video> or <image> (got <${node.tag}>)`, { hostXmlId: mut.hostXmlId, tag: node.tag });
    }
    const patchEntries = Object.entries(mut.patch || {});
    if (patchEntries.length === 0) continue;

    const adjNodes = node.children.filter((c) => c.tag === 'adjust');
    if (adjNodes.length > 1) {
      throw fail('ADJUST_XML_INVALID', `Segment id="${mut.hostXmlId}" has multiple <adjust> children`, { hostXmlId: mut.hostXmlId });
    }
    if (adjNodes.length === 0) {
      if (node.selfClosing) {
        throw fail('ADJUST_XML_INVALID', `Cannot insert <adjust> into self-closing <${node.tag} id="${mut.hostXmlId}"/>`);
      }
      const attrsStr = patchEntries.map(([k, v]) => `${k}="${escapeXmlAttrValue(formatNum(v))}"`).join(' ');
      const closeStart = xml.lastIndexOf(`</${node.tag}`, node.end);
      const beforeClose = xml.slice(node.innerStart, closeStart);
      const trailingWsMatch = /\n([ \t]*)$/.exec(beforeClose);
      const indent = trailingWsMatch ? `${trailingWsMatch[1]}  ` : '      ';
      const parentIndent = trailingWsMatch ? trailingWsMatch[1] : '    ';
      const insertText = trailingWsMatch
        ? `  <adjust ${attrsStr} />\n${parentIndent}`
        : `\n${indent}<adjust ${attrsStr} />\n${parentIndent}`;
      edits.push({ start: closeStart, end: closeStart, replacement: insertText });
      continue;
    }

    const adj = adjNodes[0];
    if (adj.children.some((c) => c.tag === 'keyframes')) {
      throw fail('UNSUPPORTED_ADJUST_TARGET', `<adjust> on "${mut.hostXmlId}" contains <keyframes> and cannot be safely edited`, { hostXmlId: mut.hostXmlId });
    }
    const toInsert = [];
    for (const [k, v] of patchEntries) {
      const valStr = escapeXmlAttrValue(formatNum(v));
      const span = adj.attrSpans[k];
      if (span) {
        edits.push({ start: span.valueStart, end: span.valueEnd, replacement: valStr });
      } else {
        toInsert.push(`${k}="${valStr}"`);
      }
    }
    if (toInsert.length > 0) {
      const insertPos = adj.selfClosing ? adj.openTagEnd - 2 : adj.openTagEnd - 1;
      // Preserve clean spacing before `/>` or `>`
      const prefix = xml[insertPos - 1] === ' ' ? '' : ' ';
      const suffix = adj.selfClosing ? ' ' : '';
      edits.push({ start: insertPos, end: insertPos, replacement: `${prefix}${toInsert.join(' ')}${suffix}` });
    }
  }

  edits.sort((a, b) => b.start - a.start);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].end > edits[i - 1].start) {
      throw fail('ADJUST_CONFLICT', 'Overlapping XML edit spans while applying adjust mutations');
    }
  }
  let updated = xml;
  for (const edit of edits) {
    updated = `${updated.slice(0, edit.start)}${edit.replacement}${updated.slice(edit.end)}`;
  }
  return { xml: updated, appliedCount: mutations.length };
}

/** Semantic diff of per-segment <adjust> state between two parsed drafts. */
export function diffDraftAdjustments(beforeParsed, afterParsed) {
  const keyOf = (s) => s.segId || s.xmlId;
  const bMap = new Map((beforeParsed?.segments || []).filter((s) => s.type === 'video' || s.type === 'image').map((s) => [keyOf(s), s]));
  const aMap = new Map((afterParsed?.segments || []).filter((s) => s.type === 'video' || s.type === 'image').map((s) => [keyOf(s), s]));
  const changed = [];
  const unchanged = [];
  for (const [k, b] of bMap.entries()) {
    const a = aMap.get(k);
    if (!a) continue;
    const bExp = b.adjust?.explicit || {};
    const aExp = a.adjust?.explicit || {};
    const bHsl = JSON.stringify(b.adjust?.hsl || []);
    const aHsl = JSON.stringify(a.adjust?.hsl || []);
    if (JSON.stringify(bExp) !== JSON.stringify(aExp) || bHsl !== aHsl || Boolean(b.adjust?.present) !== Boolean(a.adjust?.present)) {
      const fields = {};
      const keys = new Set([...Object.keys(bExp), ...Object.keys(aExp)]);
      for (const fk of keys) {
        if (bExp[fk] !== aExp[fk]) fields[fk] = { before: bExp[fk] ?? null, after: aExp[fk] ?? null };
      }
      changed.push({ segId: a.segId, xmlId: a.xmlId, fields, hslChanged: bHsl !== aHsl });
    } else {
      unchanged.push({ segId: a.segId, xmlId: a.xmlId });
    }
  }
  return { changed, unchanged, summary: { changedCount: changed.length, unchangedCount: unchanged.length } };
}
