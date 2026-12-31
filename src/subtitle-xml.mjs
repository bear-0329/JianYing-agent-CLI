// Pure native `<subtitle>` XML builder, target resolver, span-preserving
// updater/deleter, style validator, and shared preflight planner.
// Zero external dependencies; never falls back to `<text>` and never writes `time.speed`.

import { randomUUID } from 'node:crypto';
import { BlueprintKitError } from './errors.mjs';
import {
  escapeXmlAttrValue,
  parseXmlElementTree,
} from './draft-xml.mjs';
import { normalizeSubtitleCues } from './subtitle-srt.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PERCENT_RE = /^-?\d+(?:\.\d+)?%$/;
const EXPLICIT_TRANSFORM_SIZE_KEYS = [
  'max_width', 'max_height', 'width', 'height', 'scale', 'scale_x', 'scale_y',
  'fit', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom', 'overflow',
];

export const ALLOWED_SUBTITLE_STYLE_KEYS = Object.freeze([
  'size', 'color', 'bold', 'italic', 'underline', 'alpha',
  'outlineColor', 'outlineWidth', 'fontRef',
  'alignment', 'letterSpacing', 'lineSpacing',
  'shadow', 'shadowColor', 'shadowAlpha', 'shadowAngle', 'shadowDistance', 'shadowSmoothing',
  'background',
  'x', 'y', 'offsetY', 'scale', 'rotation', 'maxWidth', 'maxHeight', 'overflow',
]);

export const DEFAULT_SUBTITLE_STYLE = Object.freeze({
  size: 8,
  color: '#FFFFFF',
  bold: false,
  alpha: 1,
  alignment: 'center',
  x: 0,
  y: -0.72,
  offsetY: '-36%',
  maxWidth: '84%',
  overflow: 'wrap',
  scale: 1,
  rotation: 0,
});

function checkColor(value, field) {
  if (typeof value !== 'string' || !HEX_COLOR_RE.test(value)) {
    throw fail('INVALID_SUBTITLE_STYLE', `"${field}" must be a #RRGGBB hex color (got ${JSON.stringify(value)})`);
  }
}

function checkFiniteRange(value, field, min = -Infinity, max = Infinity, { exclusiveMin = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || (exclusiveMin ? value <= min : value < min) || value > max) {
    throw fail('INVALID_SUBTITLE_STYLE', `"${field}" must be a finite number in range (${min}, ${max}]`);
  }
}

/** Validate and normalize a subtitle style patch (for import or set_subtitle_style). */
export function validateSubtitleStyle(style, { requireNonEmpty = false } = {}) {
  if (style === undefined) {
    if (requireNonEmpty) throw fail('INVALID_SUBTITLE_STYLE', 'style must be a non-empty object');
    return {};
  }
  if (!style || typeof style !== 'object' || Array.isArray(style)) {
    throw fail('INVALID_SUBTITLE_STYLE', 'style must be a JSON object');
  }
  const keys = Object.keys(style);
  if (requireNonEmpty && keys.length === 0) {
    throw fail('INVALID_SUBTITLE_STYLE', 'style patch must specify at least one supported property');
  }
  const unknown = keys.filter((k) => !ALLOWED_SUBTITLE_STYLE_KEYS.includes(k));
  if (unknown.length) {
    throw fail('INVALID_SUBTITLE_STYLE', `Unsupported subtitle style field(s): ${unknown.join(', ')}`, { unknown });
  }
  const out = {};
  if (style.size !== undefined) { checkFiniteRange(style.size, 'style.size', 0, 200, { exclusiveMin: true }); out.size = style.size; }
  if (style.color !== undefined) { checkColor(style.color, 'style.color'); out.color = style.color.toUpperCase(); }
  if (style.bold !== undefined) { if (typeof style.bold !== 'boolean') throw fail('INVALID_SUBTITLE_STYLE', 'style.bold must be a boolean'); out.bold = style.bold; }
  if (style.italic !== undefined) { if (typeof style.italic !== 'boolean') throw fail('INVALID_SUBTITLE_STYLE', 'style.italic must be a boolean'); out.italic = style.italic; }
  if (style.underline !== undefined) { if (typeof style.underline !== 'boolean') throw fail('INVALID_SUBTITLE_STYLE', 'style.underline must be a boolean'); out.underline = style.underline; }
  if (style.alpha !== undefined) { checkFiniteRange(style.alpha, 'style.alpha', 0, 1); out.alpha = style.alpha; }
  if (style.outlineColor !== undefined) { checkColor(style.outlineColor, 'style.outlineColor'); out.outlineColor = style.outlineColor.toUpperCase(); }
  if (style.outlineWidth !== undefined) { checkFiniteRange(style.outlineWidth, 'style.outlineWidth', 0, 100); out.outlineWidth = style.outlineWidth; }
  if (style.fontRef !== undefined) {
    if (typeof style.fontRef !== 'string' || !style.fontRef.trim()) throw fail('INVALID_SUBTITLE_STYLE', 'style.fontRef must be a non-empty bound resource ref');
    out.fontRef = style.fontRef.trim();
  }
  if (style.alignment !== undefined) {
    if (!['left', 'center', 'right'].includes(style.alignment)) throw fail('INVALID_SUBTITLE_STYLE', 'style.alignment must be left, center, or right');
    out.alignment = style.alignment;
  }
  if (style.letterSpacing !== undefined) { checkFiniteRange(style.letterSpacing, 'style.letterSpacing', -100, 200); out.letterSpacing = style.letterSpacing; }
  if (style.lineSpacing !== undefined) { checkFiniteRange(style.lineSpacing, 'style.lineSpacing', -100, 200); out.lineSpacing = style.lineSpacing; }
  if (style.shadow !== undefined) { if (typeof style.shadow !== 'boolean') throw fail('INVALID_SUBTITLE_STYLE', 'style.shadow must be a boolean'); out.shadow = style.shadow; }
  if (style.shadowColor !== undefined) { checkColor(style.shadowColor, 'style.shadowColor'); out.shadowColor = style.shadowColor.toUpperCase(); }
  if (style.shadowAlpha !== undefined) { checkFiniteRange(style.shadowAlpha, 'style.shadowAlpha', 0, 100); out.shadowAlpha = style.shadowAlpha; }
  if (style.shadowAngle !== undefined) { checkFiniteRange(style.shadowAngle, 'style.shadowAngle', -180, 180); out.shadowAngle = style.shadowAngle; }
  if (style.shadowDistance !== undefined) { checkFiniteRange(style.shadowDistance, 'style.shadowDistance', 0, 100); out.shadowDistance = style.shadowDistance; }
  if (style.shadowSmoothing !== undefined) { checkFiniteRange(style.shadowSmoothing, 'style.shadowSmoothing', 0, 100); out.shadowSmoothing = style.shadowSmoothing; }
  if (style.x !== undefined) { checkFiniteRange(style.x, 'style.x', -2, 2); out.x = style.x; }
  if (style.y !== undefined) { checkFiniteRange(style.y, 'style.y', -2, 2); out.y = style.y; }
  if (style.offsetY !== undefined) {
    if (typeof style.offsetY !== 'string' || !PERCENT_RE.test(style.offsetY)) throw fail('INVALID_SUBTITLE_STYLE', 'style.offsetY must be a percentage string like "-39%"');
    out.offsetY = style.offsetY;
  }
  if (style.scale !== undefined) { checkFiniteRange(style.scale, 'style.scale', 0, 10, { exclusiveMin: true }); out.scale = style.scale; }
  if (style.rotation !== undefined) { checkFiniteRange(style.rotation, 'style.rotation', -360, 360); out.rotation = style.rotation; }
  if (style.maxWidth !== undefined) {
    if (style.maxWidth !== '-1' && (typeof style.maxWidth !== 'string' || !PERCENT_RE.test(style.maxWidth) || style.maxWidth.startsWith('-'))) {
      throw fail('INVALID_SUBTITLE_STYLE', 'style.maxWidth must be "-1" or a positive percentage string like "84%"');
    }
    out.maxWidth = style.maxWidth;
  }
  if (style.maxHeight !== undefined) {
    if (style.maxHeight !== '-1' && (typeof style.maxHeight !== 'string' || !PERCENT_RE.test(style.maxHeight) || style.maxHeight.startsWith('-'))) {
      throw fail('INVALID_SUBTITLE_STYLE', 'style.maxHeight must be "-1" or a positive percentage string like "20%"');
    }
    out.maxHeight = style.maxHeight;
  }
  if (style.overflow !== undefined) {
    if (!['scale-down', 'wrap'].includes(style.overflow)) throw fail('INVALID_SUBTITLE_STYLE', 'style.overflow must be "scale-down" or "wrap"');
    out.overflow = style.overflow;
  }
  if (style.background !== undefined) {
    const bg = style.background;
    if (!bg || typeof bg !== 'object' || Array.isArray(bg)) throw fail('INVALID_SUBTITLE_STYLE', 'style.background must be an object');
    const bgAllowed = ['enabled', 'color', 'alpha', 'style', 'width', 'height', 'radius', 'xOffset', 'yOffset'];
    const bgUnknown = Object.keys(bg).filter((k) => !bgAllowed.includes(k));
    if (bgUnknown.length) throw fail('INVALID_SUBTITLE_STYLE', `Unsupported background field(s): ${bgUnknown.join(', ')}`);
    const normBg = {};
    if (bg.enabled !== undefined) { if (typeof bg.enabled !== 'boolean') throw fail('INVALID_SUBTITLE_STYLE', 'background.enabled must be boolean'); normBg.enabled = bg.enabled; }
    if (bg.color !== undefined) { checkColor(bg.color, 'background.color'); normBg.color = bg.color.toUpperCase(); }
    if (bg.alpha !== undefined) { checkFiniteRange(bg.alpha, 'background.alpha', 0, 1); normBg.alpha = bg.alpha; }
    if (bg.style !== undefined) { if (!['square', 'wrap'].includes(bg.style)) throw fail('INVALID_SUBTITLE_STYLE', 'background.style must be square or wrap'); normBg.style = bg.style; }
    if (bg.width !== undefined) { checkFiniteRange(bg.width, 'background.width', 0, 1); normBg.width = bg.width; }
    if (bg.height !== undefined) { checkFiniteRange(bg.height, 'background.height', 0, 1); normBg.height = bg.height; }
    if (bg.radius !== undefined) { checkFiniteRange(bg.radius, 'background.radius', 0, 1); normBg.radius = bg.radius; }
    if (bg.xOffset !== undefined) { checkFiniteRange(bg.xOffset, 'background.xOffset', -1, 1); normBg.xOffset = bg.xOffset; }
    if (bg.yOffset !== undefined) { checkFiniteRange(bg.yOffset, 'background.yOffset', -1, 1); normBg.yOffset = bg.yOffset; }
    out.background = normBg;
  }
  return out;
}

/**
 * Build one native `<subtitle>` XML fragment for `<multi>`.
 * Never emits `time.speed` (forbidden by schema-rules/base.md & text.md).
 */
export function buildSubtitleXml({ id, startMs, endMs, durationMs, text, style = {} }) {
  const dur = durationMs !== undefined ? durationMs : (endMs - startMs);
  const s = { ...DEFAULT_SUBTITLE_STYLE, ...validateSubtitleStyle(style) };

  const hostAttrs = [`id="${escapeXmlAttrValue(id)}"`, `text_alignment="${escapeXmlAttrValue(s.alignment)}"`];
  if (s.fontRef) hostAttrs.push(`font_ref="${escapeXmlAttrValue(s.fontRef)}"`);
  if (s.letterSpacing !== undefined) hostAttrs.push(`letter_spacing="${s.letterSpacing}"`);
  if (s.lineSpacing !== undefined) hostAttrs.push(`line_spacing="${s.lineSpacing}"`);
  if (s.shadow !== undefined) hostAttrs.push(`text_shadow="${s.shadow ? 'true' : 'false'}"`);
  if (s.shadowColor !== undefined) hostAttrs.push(`text_shadow_color="${escapeXmlAttrValue(s.shadowColor)}"`);
  if (s.shadowAlpha !== undefined) hostAttrs.push(`text_shadow_alpha="${s.shadowAlpha}"`);
  if (s.shadowAngle !== undefined) hostAttrs.push(`text_shadow_angle="${s.shadowAngle}"`);
  if (s.shadowDistance !== undefined) hostAttrs.push(`text_shadow_distance="${s.shadowDistance}"`);
  if (s.shadowSmoothing !== undefined) hostAttrs.push(`text_shadow_smoothing="${s.shadowSmoothing}"`);

  const subAttrs = [
    `text="${escapeXmlAttrValue(text)}"`,
    `color="${escapeXmlAttrValue(s.color)}"`,
    `text_alpha="${s.alpha}"`,
    `size="${s.size}"`,
    `text_bold="${s.bold ? 'true' : 'false'}"`,
  ];
  if (s.italic !== undefined) subAttrs.push(`text_italic="${s.italic ? 'true' : 'false'}"`);
  if (s.underline !== undefined) subAttrs.push(`text_underline="${s.underline ? 'true' : 'false'}"`);
  if (s.outlineColor !== undefined) subAttrs.push(`text_outline_color="${escapeXmlAttrValue(s.outlineColor)}"`);
  if (s.outlineWidth !== undefined) subAttrs.push(`text_outline_width="${s.outlineWidth}"`);

  // Use relative layout when caller requests positive maxWidth/maxHeight or overflow="wrap" or offsetY;
  // otherwise use absolute layout with max_width="-1" max_height="-1" (avoids -100707 and 0.867857 shrink).
  const useRelative = Boolean(
    s.offsetY !== undefined
    || (s.maxWidth !== undefined && s.maxWidth !== '-1')
    || (s.maxHeight !== undefined && s.maxHeight !== '-1')
    || s.overflow === 'wrap',
  );
  let transformXml;
  if (useRelative) {
    const offsetY = s.offsetY ?? `${Math.round(s.y * 50 * 10) / 10}%`;
    const tAttrs = ['align-self="center"', 'justify-self="center"', `offset_y="${escapeXmlAttrValue(offsetY)}"`];
    if (s.maxWidth !== undefined) tAttrs.push(`max_width="${escapeXmlAttrValue(s.maxWidth)}"`);
    else tAttrs.push('max_width="-1"');
    if (s.maxHeight !== undefined) tAttrs.push(`max_height="${escapeXmlAttrValue(s.maxHeight)}"`);
    else tAttrs.push('max_height="-1"');
    if (s.overflow !== undefined) tAttrs.push(`overflow="${escapeXmlAttrValue(s.overflow)}"`);
    if (s.scale !== 1) tAttrs.push(`scale="${s.scale}"`);
    if (s.rotation !== 0) tAttrs.push(`rotation="${s.rotation}"`);
    transformXml = `<transform ${tAttrs.join(' ')}/>`;
  } else {
    transformXml = `<transform layout="absolute" x="${s.x}" y="${s.y}" scale="${s.scale}" rotation="${s.rotation}" max_width="-1" max_height="-1"/>`;
  }

  let bgXml = '';
  if (s.background && s.background.enabled !== false) {
    const bg = s.background;
    const bgAttrs = ['enabled="true"'];
    if (bg.color !== undefined) bgAttrs.push(`color="${escapeXmlAttrValue(bg.color)}"`);
    if (bg.alpha !== undefined) bgAttrs.push(`alpha="${bg.alpha}"`);
    if (bg.style !== undefined) bgAttrs.push(`style="${escapeXmlAttrValue(bg.style)}"`);
    if (bg.width !== undefined) bgAttrs.push(`width="${bg.width}"`);
    if (bg.height !== undefined) bgAttrs.push(`height="${bg.height}"`);
    if (bg.radius !== undefined) bgAttrs.push(`radius="${bg.radius}"`);
    if (bg.xOffset !== undefined) bgAttrs.push(`x_offset="${bg.xOffset}"`);
    if (bg.yOffset !== undefined) bgAttrs.push(`y_offset="${bg.yOffset}"`);
    bgXml = `<text_background ${bgAttrs.join(' ')}/>`;
  }

  return `<subtitle ${hostAttrs.join(' ')}><time start="${startMs}" duration="${dur}"/><content><sub ${subAttrs.join(' ')}/></content>${bgXml}${transformXml}</subtitle>`;
}

/**
 * Resolve a single editable plain `<subtitle>` segment by stable `segId` (or `xmlId`).
 * Strictly rejects `<text>`, `<lyrics>`, template subtitles, keywords, multi-sub or range-styled subtitles.
 */
export function resolveSubtitleTarget(parsed, { target, expectedText, expectedStartMs, expectedEndMs } = {}) {
  if (!parsed || !Array.isArray(parsed.segments)) {
    throw fail('DRAFT_XML_INVALID', 'Parsed draft is required to resolve subtitle target');
  }
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw fail('INVALID_OPERATIONS', 'subtitle target must be an object with segId or xmlId');
  }
  const { segId, xmlId } = target;
  if (!segId && !xmlId) {
    throw fail('INVALID_OPERATIONS', 'subtitle target must specify segId (preferred) or xmlId');
  }
  let hits;
  if (segId) {
    hits = parsed.segments.filter((s) => s.segId === segId);
    if (hits.length === 0) throw fail('TARGET_SEGMENT_NOT_FOUND', `No segment found with segId "${segId}"`, { target });
    if (hits.length > 1) throw fail('AMBIGUOUS_SUBTITLE_TARGET', `Multiple segments share segId "${segId}"`, { target });
    if (xmlId && hits[0].xmlId !== xmlId) {
      throw fail('TARGET_LOCATOR_MISMATCH', `Segment segId "${segId}" resolved to xmlId "${hits[0].xmlId}", not "${xmlId}"`, { target });
    }
  } else {
    hits = parsed.segments.filter((s) => s.xmlId === xmlId);
    if (hits.length === 0) throw fail('TARGET_SEGMENT_NOT_FOUND', `No segment found with xmlId "${xmlId}"`, { target });
    if (hits.length > 1) throw fail('AMBIGUOUS_SUBTITLE_TARGET', `Multiple segments share xmlId "${xmlId}"`, { target });
  }
  const seg = hits[0];
  if (seg.type !== 'subtitle') {
    throw fail('UNSUPPORTED_SUBTITLE_TARGET', `Segment ${seg.segId || seg.xmlId} has type <${seg.type}>; subtitle operations only accept native <subtitle> segments`, {
      target, actualType: seg.type,
    });
  }
  if (!seg.editablePlainSubtitle) {
    throw fail('UNSUPPORTED_COMPLEX_SUBTITLE', `Subtitle ${seg.segId || seg.xmlId} cannot be safely edited: ${seg.editRejectionReason || 'complex template/keyword/rich-sub structure'}`, {
      target,
      hasTemplate: seg.hasTemplate,
      hasKeywords: seg.hasKeywords,
      hasRangeStyles: seg.hasRangeStyles,
      subCount: seg.subCount,
    });
  }
  if (expectedText !== undefined && seg.text !== expectedText) {
    throw fail('SUBTITLE_VALUE_MISMATCH', `Expected subtitle text "${expectedText}" on ${seg.segId || seg.xmlId}, found "${seg.text}"`, {
      target, expectedText, actualText: seg.text,
    });
  }
  if (expectedStartMs !== undefined && seg.startMs !== expectedStartMs) {
    throw fail('SUBTITLE_VALUE_MISMATCH', `Expected subtitle startMs=${expectedStartMs} on ${seg.segId || seg.xmlId}, found ${seg.startMs}`, {
      target, expectedStartMs, actualStartMs: seg.startMs,
    });
  }
  if (expectedEndMs !== undefined && seg.endMs !== expectedEndMs) {
    throw fail('SUBTITLE_VALUE_MISMATCH', `Expected subtitle endMs=${expectedEndMs} on ${seg.segId || seg.xmlId}, found ${seg.endMs}`, {
      target, expectedEndMs, actualEndMs: seg.endMs,
    });
  }
  return seg;
}

function setOrInsertAttrEdit(edits, node, attrName, value) {
  const escaped = escapeXmlAttrValue(String(value));
  const span = node.attrSpans[attrName];
  if (span) {
    edits.push({ start: span.valueStart, end: span.valueEnd, replacement: escaped });
  } else {
    const pos = node.selfClosing ? node.openTagEnd - 2 : node.openTagEnd - 1;
    edits.push({ start: pos, end: pos, replacement: ` ${attrName}="${escaped}"` });
  }
}

function applySpanEdits(xml, edits) {
  // Stable descending sort; preserve insertion order for same-offset insertions.
  const indexed = edits.map((e, i) => ({ ...e, _i: i }));
  indexed.sort((a, b) => (b.start - a.start) || (b._i - a._i));
  let out = xml;
  for (const e of indexed) {
    out = `${out.slice(0, e.start)}${e.replacement}${out.slice(e.end)}`;
  }
  return out;
}

function findUniqueSubtitleNode(xml, targetXmlId) {
  const doc = parseXmlElementTree(xml);
  const draftEl = doc.children.find((c) => c.tag === 'draft');
  if (!draftEl) throw fail('DRAFT_XML_INVALID', 'Missing <draft> root element');
  const multiEl = draftEl.children.find((c) => c.tag === 'multi');
  const all = [];
  for (const container of draftEl.children) {
    if (container.tag === 'main' || container.tag === 'multi') {
      for (const child of container.children) all.push(child);
    }
  }
  const hits = all.filter((n) => n.attrs.id === targetXmlId);
  if (hits.length === 0) throw fail('TARGET_SEGMENT_NOT_FOUND', `Target node id="${targetXmlId}" not found in blueprint XML`, { targetXmlId });
  if (hits.length > 1) throw fail('AMBIGUOUS_SUBTITLE_TARGET', `Multiple nodes share id="${targetXmlId}"`, { targetXmlId });
  const node = hits[0];
  if (node.tag !== 'subtitle') {
    throw fail('UNSUPPORTED_SUBTITLE_TARGET', `Node id="${targetXmlId}" is <${node.tag}>, not <subtitle>`, { targetXmlId, tag: node.tag });
  }
  if (node.children.some((c) => c.tag === 'template' || c.tag === 'keyword')) {
    throw fail('UNSUPPORTED_COMPLEX_SUBTITLE', `Subtitle id="${targetXmlId}" has <template> or <keyword> children`, { targetXmlId });
  }
  return { doc, draftEl, multiEl, node };
}

/**
 * In-place span-preserving update of a single plain `<subtitle>` node in XML.
 * Only touches attributes explicitly provided (text, startMs/endMs, style patch),
 * preserving all untouched attributes and sibling nodes byte-for-byte.
 */
export function updateSubtitleInXml(xml, {
  targetXmlId,
  text,
  startMs,
  endMs,
  style,
  preserveUnboundedTransform = true,
} = {}) {
  const { node } = findUniqueSubtitleNode(xml, targetXmlId);
  const timeNode = node.children.find((c) => c.tag === 'time');
  const contentNode = node.children.find((c) => c.tag === 'content');
  const transformNode = node.children.find((c) => c.tag === 'transform');
  const bgNode = node.children.find((c) => c.tag === 'text_background');

  if (!contentNode) throw fail('UNSUPPORTED_COMPLEX_SUBTITLE', `Subtitle id="${targetXmlId}" missing <content>`);
  const subNodes = contentNode.children.filter((c) => c.tag === 'sub');
  if (subNodes.length !== 1 || subNodes[0].attrs.range_start !== undefined || subNodes[0].attrs.range_end !== undefined) {
    throw fail('UNSUPPORTED_COMPLEX_SUBTITLE', `Subtitle id="${targetXmlId}" has multi-sub or range-styled content`, { targetXmlId, subCount: subNodes.length });
  }
  const subNode = subNodes[0];
  const edits = [];

  if (text !== undefined) {
    setOrInsertAttrEdit(edits, subNode, 'text', text);
  }

  if (startMs !== undefined || endMs !== undefined) {
    if (!timeNode) throw fail('DRAFT_XML_INVALID', `Subtitle id="${targetXmlId}" missing <time>`);
    const curStart = Number(timeNode.attrs.start);
    const curDur = Number(timeNode.attrs.duration);
    const nextStart = startMs !== undefined ? startMs : curStart;
    const nextEnd = endMs !== undefined ? endMs : (curStart + curDur);
    const nextDur = nextEnd - nextStart;
    if (!Number.isInteger(nextStart) || nextStart < 0 || !Number.isInteger(nextDur) || nextDur <= 0) {
      throw fail('INVALID_SRT_DURATION', `Invalid updated subtitle interval ${nextStart}..${nextEnd} on id="${targetXmlId}"`);
    }
    setOrInsertAttrEdit(edits, timeNode, 'start', nextStart);
    setOrInsertAttrEdit(edits, timeNode, 'duration', nextDur);
  }

  const s = style ? validateSubtitleStyle(style) : null;
  let explicitTransformUpdated = false;
  if (s) {
    if (s.alignment !== undefined) setOrInsertAttrEdit(edits, node, 'text_alignment', s.alignment);
    if (s.fontRef !== undefined) setOrInsertAttrEdit(edits, node, 'font_ref', s.fontRef);
    if (s.letterSpacing !== undefined) setOrInsertAttrEdit(edits, node, 'letter_spacing', s.letterSpacing);
    if (s.lineSpacing !== undefined) setOrInsertAttrEdit(edits, node, 'line_spacing', s.lineSpacing);
    if (s.shadow !== undefined) setOrInsertAttrEdit(edits, node, 'text_shadow', s.shadow ? '1' : '0');
    if (s.shadowColor !== undefined) setOrInsertAttrEdit(edits, node, 'text_shadow_color', s.shadowColor);
    if (s.shadowAlpha !== undefined) setOrInsertAttrEdit(edits, node, 'text_shadow_alpha', s.shadowAlpha);
    if (s.shadowAngle !== undefined) setOrInsertAttrEdit(edits, node, 'text_shadow_angle', s.shadowAngle);
    if (s.shadowDistance !== undefined) setOrInsertAttrEdit(edits, node, 'text_shadow_distance', s.shadowDistance);
    if (s.shadowSmoothing !== undefined) setOrInsertAttrEdit(edits, node, 'text_shadow_smoothing', s.shadowSmoothing);

    if (s.size !== undefined) setOrInsertAttrEdit(edits, subNode, 'size', s.size);
    if (s.color !== undefined) setOrInsertAttrEdit(edits, subNode, 'color', s.color);
    if (s.bold !== undefined) setOrInsertAttrEdit(edits, subNode, 'text_bold', s.bold ? '1' : '0');
    if (s.italic !== undefined) setOrInsertAttrEdit(edits, subNode, 'text_italic', s.italic ? '1' : '0');
    if (s.underline !== undefined) setOrInsertAttrEdit(edits, subNode, 'text_underline', s.underline ? '1' : '0');
    if (s.alpha !== undefined) setOrInsertAttrEdit(edits, subNode, 'text_alpha', s.alpha);
    if (s.outlineColor !== undefined) setOrInsertAttrEdit(edits, subNode, 'text_outline_color', s.outlineColor);
    if (s.outlineWidth !== undefined) setOrInsertAttrEdit(edits, subNode, 'text_outline_width', s.outlineWidth);

    if (transformNode) {
      if (s.offsetY !== undefined) { setOrInsertAttrEdit(edits, transformNode, 'offset_y', s.offsetY); explicitTransformUpdated = true; }
      else if (s.y !== undefined && transformNode.attrs.layout !== 'absolute') {
        const pct = `${Math.round(s.y * 50 * 10) / 10}%`;
        setOrInsertAttrEdit(edits, transformNode, 'offset_y', pct);
        explicitTransformUpdated = true;
      } else if (s.y !== undefined) {
        setOrInsertAttrEdit(edits, transformNode, 'y', s.y);
        explicitTransformUpdated = true;
      }
      if (s.scale !== undefined) { setOrInsertAttrEdit(edits, transformNode, 'scale', s.scale); explicitTransformUpdated = true; }
      if (s.rotation !== undefined) { setOrInsertAttrEdit(edits, transformNode, 'rotation', s.rotation); explicitTransformUpdated = true; }
      if (s.maxWidth !== undefined) { setOrInsertAttrEdit(edits, transformNode, 'max_width', s.maxWidth); explicitTransformUpdated = true; }
      if (s.maxHeight !== undefined) { setOrInsertAttrEdit(edits, transformNode, 'max_height', s.maxHeight); explicitTransformUpdated = true; }
      if (s.overflow !== undefined) { setOrInsertAttrEdit(edits, transformNode, 'overflow', s.overflow); explicitTransformUpdated = true; }
    }

    if (s.background !== undefined) {
      const bg = s.background;
      if (bg.enabled === false) {
        if (bgNode) edits.push({ start: bgNode.start, end: bgNode.end, replacement: '' });
      } else if (bgNode) {
        if (bg.color !== undefined) setOrInsertAttrEdit(edits, bgNode, 'color', bg.color);
        if (bg.alpha !== undefined) setOrInsertAttrEdit(edits, bgNode, 'alpha', bg.alpha);
        if (bg.style !== undefined) setOrInsertAttrEdit(edits, bgNode, 'style', bg.style);
        if (bg.width !== undefined) setOrInsertAttrEdit(edits, bgNode, 'width', bg.width);
        if (bg.height !== undefined) setOrInsertAttrEdit(edits, bgNode, 'height', bg.height);
        if (bg.radius !== undefined) setOrInsertAttrEdit(edits, bgNode, 'radius', bg.radius);
        if (bg.xOffset !== undefined) setOrInsertAttrEdit(edits, bgNode, 'x_offset', bg.xOffset);
        if (bg.yOffset !== undefined) setOrInsertAttrEdit(edits, bgNode, 'y_offset', bg.yOffset);
      } else {
        const bgAttrs = ['enabled="true"'];
        if (bg.color !== undefined) bgAttrs.push(`color="${escapeXmlAttrValue(bg.color)}"`);
        if (bg.alpha !== undefined) bgAttrs.push(`alpha="${bg.alpha}"`);
        if (bg.style !== undefined) bgAttrs.push(`style="${escapeXmlAttrValue(bg.style)}"`);
        if (bg.width !== undefined) bgAttrs.push(`width="${bg.width}"`);
        if (bg.height !== undefined) bgAttrs.push(`height="${bg.height}"`);
        if (bg.radius !== undefined) bgAttrs.push(`radius="${bg.radius}"`);
        if (bg.xOffset !== undefined) bgAttrs.push(`x_offset="${bg.xOffset}"`);
        if (bg.yOffset !== undefined) bgAttrs.push(`y_offset="${bg.yOffset}"`);
        edits.push({ start: node.innerEnd, end: node.innerEnd, replacement: `<text_background ${bgAttrs.join(' ')}/>` });
      }
    }
  }

  // Same unbounded-transform preservation rule verified in R1.1b:
  // If native sync omitted max_width="-1" max_height="-1" and no explicit size/scale/wrap constraint exists,
  // re-assert -1 so editing subtitle text/style doesn't trigger JianYing's default 80%/20% scale-down.
  let transformPreservedUnbounded = false;
  if (preserveUnboundedTransform && transformNode && transformNode.attrs.layout !== 'absolute') {
    const hasExistingConstraint = EXPLICIT_TRANSFORM_SIZE_KEYS.some((k) => transformNode.attrs[k] !== undefined);
    const hasNewConstraint = Boolean(s && (s.scale !== undefined || s.maxWidth !== undefined || s.maxHeight !== undefined || s.overflow !== undefined));
    if (!hasExistingConstraint && !hasNewConstraint) {
      setOrInsertAttrEdit(edits, transformNode, 'max_width', '-1');
      setOrInsertAttrEdit(edits, transformNode, 'max_height', '-1');
      transformPreservedUnbounded = true;
    }
  }

  return {
    xml: applySpanEdits(xml, edits),
    targetXmlId,
    transformPreservedUnbounded,
    explicitTransformUpdated,
  };
}

/** Delete exact `<subtitle id="...">...</subtitle>` elements by xmlId without touching other tracks. */
export function deleteSubtitlesInXml(xml, targetXmlIds) {
  const idSet = new Set(targetXmlIds);
  const doc = parseXmlElementTree(xml);
  const draftEl = doc.children.find((c) => c.tag === 'draft');
  if (!draftEl) throw fail('DRAFT_XML_INVALID', 'Missing <draft> root element');
  const edits = [];
  const found = new Set();
  for (const container of draftEl.children) {
    if (container.tag !== 'multi') continue;
    for (const child of container.children) {
      if (child.tag === 'subtitle' && idSet.has(child.attrs.id)) {
        edits.push({ start: child.start, end: child.end, replacement: '' });
        found.add(child.attrs.id);
      }
    }
  }
  for (const id of idSet) {
    if (!found.has(id)) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `Subtitle xmlId="${id}" not found for deletion`, { xmlId: id });
    }
  }
  return applySpanEdits(xml, edits);
}

/** Append `<subtitle>` fragments inside `<multi>...</multi>`. */
export function appendSubtitlesInXml(xml, fragments) {
  if (!fragments.length) return xml;
  const joined = fragments.join('');
  if (/<\/multi>/.test(xml)) return xml.replace(/<\/multi>/, `${joined}</multi>`);
  if (/<multi\s*\/>/.test(xml)) return xml.replace(/<multi\s*\/>/, `<multi>${joined}</multi>`);
  if (/<\/draft>/.test(xml)) return xml.replace(/<\/draft>/, `<multi>${joined}</multi></draft>`);
  throw fail('DRAFT_XML_INVALID', 'Cannot locate <multi> or </draft> to append subtitles');
}

function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Shared read-only planner used by BOTH preflight and real execution.
 * Computes exact added/updated/deleted/unchanged counts, duplicate detection,
 * overlap/bounds conflicts, and synthetic XML mutation plan.
 */
export function planSubtitleOperations(parsed, ops, { fps = 30 } = {}) {
  const mainDurationMs = parsed.timing?.mainDurationMs ?? null;
  // Maintain a virtual mutable state of existing subtitles across ops in the same request.
  const activeSubs = new Map();
  for (const seg of parsed.segments) {
    if (seg.type === 'subtitle') {
      const key = seg.segId || seg.xmlId;
      activeSubs.set(key, {
        key,
        segId: seg.segId,
        xmlId: seg.xmlId,
        startMs: seg.startMs,
        endMs: seg.endMs,
        durationMs: seg.durationMs,
        text: seg.text,
        editablePlainSubtitle: seg.editablePlainSubtitle,
        editRejectionReason: seg.editRejectionReason,
        hasTemplate: seg.hasTemplate,
        hasKeywords: seg.hasKeywords,
        hasRangeStyles: seg.hasRangeStyles,
        subCount: seg.subCount,
        isNew: false,
      });
    }
  }

  const perOpPlans = [];
  let addedCount = 0;
  let updatedCount = 0;
  let deletedCount = 0;
  const initialCount = activeSubs.size;
  const mutatedKeys = new Set();

  const findBySegId = (segId, opIndex) => {
    const matches = Array.from(activeSubs.values()).filter((s) => s.segId === segId);
    if (matches.length === 0) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `operations[${opIndex}]: subtitle segId="${segId}" not found`, { opIndex, segId });
    }
    if (matches.length > 1) {
      throw fail('AMBIGUOUS_SUBTITLE_TARGET', `operations[${opIndex}]: multiple subtitles share segId="${segId}"`, { opIndex, segId });
    }
    const seg = matches[0];
    if (!seg.editablePlainSubtitle) {
      throw fail('UNSUPPORTED_COMPLEX_SUBTITLE', `operations[${opIndex}]: subtitle segId="${segId}" is not editable (${seg.editRejectionReason || 'complex'})`, { opIndex, segId });
    }
    return seg;
  };

  for (let opIndex = 0; opIndex < ops.length; opIndex++) {
    const op = ops[opIndex];
    if (op.type === 'import_subtitles') {
      const style = validateSubtitleStyle(op.style);
      const maxDur = op.allowOutOfBounds ? null : mainDurationMs;
      const parsedCues = normalizeSubtitleCues({ srtText: op.srtText, cues: op.cues }, {
        allowOverlap: Boolean(op.allowOverlap),
        maxDurationMs: maxDur,
      });
      const existingList = Array.from(activeSubs.values());
      const exactMatches = [];
      const nonMatches = [];
      for (const cue of parsedCues.cues) {
        const dup = existingList.find((e) => e.startMs === cue.startMs && e.endMs === cue.endMs && e.text === cue.text);
        if (dup) exactMatches.push({ cue, existingSegId: dup.segId });
        else nonMatches.push(cue);
      }

      const onDuplicate = op.onDuplicate || 'reject';
      if (exactMatches.length === parsedCues.cues.length) {
        if (onDuplicate === 'skip') {
          perOpPlans.push({
            opIndex,
            type: 'import_subtitles',
            duplicateStatus: 'all_duplicate',
            inputCount: parsedCues.cueCount,
            addedCount: 0,
            skippedCount: exactMatches.length,
            noOp: true,
            cues: [],
          });
          continue;
        }
        throw fail('SUBTITLE_DUPLICATE_IMPORT', `operations[${opIndex}]: all ${parsedCues.cueCount} subtitles already exist identically in the draft; pass onDuplicate="skip" or use replace_subtitles`, {
          opIndex, duplicateStatus: 'all_duplicate', duplicateCount: exactMatches.length,
        });
      }
      if (exactMatches.length > 0) {
        throw fail('SUBTITLE_PARTIAL_DUPLICATE', `operations[${opIndex}]: ${exactMatches.length} of ${parsedCues.cueCount} subtitles already exist in the draft; specify replace_subtitles with explicit segIds instead of partial re-import`, {
          opIndex, duplicateStatus: 'partial_duplicate', duplicateCount: exactMatches.length, inputCount: parsedCues.cueCount,
        });
      }

      // Check overlaps against existing subtitles
      if (!op.allowOverlap) {
        for (const cue of parsedCues.cues) {
          const conflict = existingList.find((e) => intervalsOverlap(cue.startMs, cue.endMs, e.startMs, e.endMs));
          if (conflict) {
            throw fail('SUBTITLE_OVERLAP_CONFLICT', `operations[${opIndex}]: cue #${cue.index + 1} (line ${cue.sourceLine}, ${cue.startMs}-${cue.endMs}ms) overlaps existing subtitle ${conflict.segId || conflict.xmlId} (${conflict.startMs}-${conflict.endMs}ms)`, {
              opIndex, cueIndex: cue.index, sourceLine: cue.sourceLine, conflictSegId: conflict.segId,
            });
          }
        }
      }

      const plannedCues = parsedCues.cues.map((cue) => {
        const xmlId = `r2-sub-${randomUUID().slice(0, 8)}`;
        activeSubs.set(xmlId, {
          key: xmlId, segId: null, xmlId, startMs: cue.startMs, endMs: cue.endMs, durationMs: cue.durationMs,
          text: cue.text, editablePlainSubtitle: true, isNew: true,
        });
        return { ...cue, xmlId, style };
      });
      addedCount += plannedCues.length;
      perOpPlans.push({
        opIndex,
        type: 'import_subtitles',
        duplicateStatus: 'none',
        inputCount: parsedCues.cueCount,
        addedCount: plannedCues.length,
        skippedCount: 0,
        noOp: false,
        cues: plannedCues,
        style,
      });
    } else if (op.type === 'update_subtitle') {
      const targetSeg = resolveSubtitleTarget({
        segments: [
          ...parsed.segments.filter((s) => s.type !== 'subtitle'),
          ...Array.from(activeSubs.values()).map((s) => ({ ...s, type: 'subtitle' })),
        ],
      }, {
        target: op.target,
        expectedText: op.expectedText,
        expectedStartMs: op.expectedStartMs,
        expectedEndMs: op.expectedEndMs,
      });
      const nextStart = op.startMs !== undefined ? op.startMs : targetSeg.startMs;
      const nextEnd = op.endMs !== undefined ? op.endMs : targetSeg.endMs;
      if (!Number.isInteger(nextStart) || nextStart < 0 || !Number.isInteger(nextEnd) || nextEnd <= nextStart) {
        throw fail('INVALID_SRT_DURATION', `operations[${opIndex}]: invalid subtitle interval ${nextStart}..${nextEnd}`, { opIndex });
      }
      if (!op.allowOutOfBounds && mainDurationMs !== null && nextEnd > mainDurationMs) {
        throw fail('SUBTITLE_OUT_OF_BOUNDS', `operations[${opIndex}]: updated endMs=${nextEnd} exceeds main track duration ${mainDurationMs}ms`, { opIndex, endMs: nextEnd, maxDurationMs: mainDurationMs });
      }
      if (!op.allowOverlap) {
        for (const other of activeSubs.values()) {
          if (other.key === targetSeg.key) continue;
          if (intervalsOverlap(nextStart, nextEnd, other.startMs, other.endMs)) {
            throw fail('SUBTITLE_OVERLAP_CONFLICT', `operations[${opIndex}]: updated interval ${nextStart}-${nextEnd}ms overlaps subtitle ${other.segId || other.xmlId} (${other.startMs}-${other.endMs}ms)`, {
              opIndex, conflictSegId: other.segId,
            });
          }
        }
      }
      const nextText = op.text !== undefined ? op.text : targetSeg.text;
      const cur = activeSubs.get(targetSeg.key);
      cur.startMs = nextStart;
      cur.endMs = nextEnd;
      cur.durationMs = nextEnd - nextStart;
      cur.text = nextText;
      mutatedKeys.add(targetSeg.key);
      updatedCount += 1;
      perOpPlans.push({
        opIndex,
        type: 'update_subtitle',
        segId: targetSeg.segId,
        xmlId: targetSeg.xmlId,
        previousText: targetSeg.text,
        newText: nextText,
        startMs: nextStart,
        endMs: nextEnd,
      });
    } else if (op.type === 'shift_subtitles') {
      const selected = op.segIds.map((id) => findBySegId(id, opIndex));
      const selectedKeys = new Set(selected.map((s) => s.key));
      const shifted = selected.map((s) => ({
        seg: s,
        newStartMs: s.startMs + op.offsetMs,
        newEndMs: s.endMs + op.offsetMs,
      }));
      for (const item of shifted) {
        if (item.newStartMs < 0) {
          throw fail('SUBTITLE_OUT_OF_BOUNDS', `operations[${opIndex}]: shifting ${item.seg.segId} by ${op.offsetMs}ms yields negative startMs=${item.newStartMs}`, { opIndex, segId: item.seg.segId });
        }
        if (!op.allowOutOfBounds && mainDurationMs !== null && item.newEndMs > mainDurationMs) {
          throw fail('SUBTITLE_OUT_OF_BOUNDS', `operations[${opIndex}]: shifting ${item.seg.segId} by ${op.offsetMs}ms yields endMs=${item.newEndMs} > ${mainDurationMs}ms`, { opIndex, segId: item.seg.segId });
        }
        if (!op.allowOverlap) {
          for (const other of activeSubs.values()) {
            if (selectedKeys.has(other.key)) continue;
            if (intervalsOverlap(item.newStartMs, item.newEndMs, other.startMs, other.endMs)) {
              throw fail('SUBTITLE_OVERLAP_CONFLICT', `operations[${opIndex}]: shifted ${item.seg.segId} (${item.newStartMs}-${item.newEndMs}ms) overlaps ${other.segId || other.xmlId}`, { opIndex, segId: item.seg.segId, conflictSegId: other.segId });
            }
          }
        }
      }
      for (const item of shifted) {
        item.seg.startMs = item.newStartMs;
        item.seg.endMs = item.newEndMs;
        mutatedKeys.add(item.seg.key);
      }
      updatedCount += shifted.length;
      perOpPlans.push({
        opIndex,
        type: 'shift_subtitles',
        offsetMs: op.offsetMs,
        items: shifted.map((x) => ({ segId: x.seg.segId, xmlId: x.seg.xmlId, startMs: x.newStartMs, endMs: x.newEndMs })),
      });
    } else if (op.type === 'delete_subtitles') {
      const selected = op.segIds.map((id) => findBySegId(id, opIndex));
      for (const s of selected) {
        activeSubs.delete(s.key);
        mutatedKeys.add(s.key);
      }
      deletedCount += selected.length;
      perOpPlans.push({
        opIndex,
        type: 'delete_subtitles',
        deleted: selected.map((s) => ({ segId: s.segId, xmlId: s.xmlId })),
      });
    } else if (op.type === 'replace_subtitles') {
      const selected = op.segIds.map((id) => findBySegId(id, opIndex));
      const style = validateSubtitleStyle(op.style);
      const maxDur = op.allowOutOfBounds ? null : mainDurationMs;
      const parsedCues = normalizeSubtitleCues({ srtText: op.srtText, cues: op.cues }, {
        allowOverlap: Boolean(op.allowOverlap),
        maxDurationMs: maxDur,
      });
      const selectedKeys = new Set(selected.map((s) => s.key));
      if (!op.allowOverlap) {
        for (const cue of parsedCues.cues) {
          for (const other of activeSubs.values()) {
            if (selectedKeys.has(other.key)) continue;
            if (intervalsOverlap(cue.startMs, cue.endMs, other.startMs, other.endMs)) {
              throw fail('SUBTITLE_OVERLAP_CONFLICT', `operations[${opIndex}]: replacement cue #${cue.index + 1} (${cue.startMs}-${cue.endMs}ms) overlaps kept subtitle ${other.segId || other.xmlId}`, { opIndex, cueIndex: cue.index, conflictSegId: other.segId });
            }
          }
        }
      }
      for (const s of selected) {
        activeSubs.delete(s.key);
        mutatedKeys.add(s.key);
      }
      const plannedCues = parsedCues.cues.map((cue) => {
        const xmlId = `r2-sub-${randomUUID().slice(0, 8)}`;
        activeSubs.set(xmlId, {
          key: xmlId, segId: null, xmlId, startMs: cue.startMs, endMs: cue.endMs, durationMs: cue.durationMs,
          text: cue.text, editablePlainSubtitle: true, isNew: true,
        });
        return { ...cue, xmlId, style };
      });
      deletedCount += selected.length;
      addedCount += plannedCues.length;
      perOpPlans.push({
        opIndex,
        type: 'replace_subtitles',
        deleted: selected.map((s) => ({ segId: s.segId, xmlId: s.xmlId })),
        cues: plannedCues,
        style,
      });
    } else if (op.type === 'set_subtitle_style') {
      const style = validateSubtitleStyle(op.style, { requireNonEmpty: true });
      const selected = op.segIds.map((id) => findBySegId(id, opIndex));
      for (const s of selected) mutatedKeys.add(s.key);
      updatedCount += selected.length;
      perOpPlans.push({
        opIndex,
        type: 'set_subtitle_style',
        style,
        items: selected.map((s) => ({ segId: s.segId, xmlId: s.xmlId })),
      });
    }
  }

  return {
    fps,
    mainDurationMs,
    initialSubtitleCount: initialCount,
    finalSubtitleCount: activeSubs.size,
    summary: {
      addedCount,
      updatedCount,
      deletedCount,
      unchangedCount: Math.max(0, initialCount - mutatedKeys.size),
    },
    perOpPlans,
  };
}
