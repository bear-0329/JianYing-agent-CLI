// Pure XMLDraft blueprint parser, targeted plain-text updater, and semantic differ.
// Zero external dependencies, no filesystem/runtime I/O — fully testable offline.

import { BlueprintKitError } from './errors.mjs';
import {
  extractTransitionFromNode,
  buildCutpointsAndTransitions,
  diffDraftTransitions,
} from './transition-xml.mjs';
import {
  extractAdjustFromNode,
  diffDraftAdjustments,
} from './color-adjustment.mjs';
import {
  extractLocalFiltersFromNode,
  extractLocalEffectsFromNode,
  extractStandaloneVisualNodes,
  diffDraftVisualEffects,
} from './visual-effects.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

export function decodeXmlEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function escapeXmlAttrValue(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r\n/g, '&#10;')
    .replace(/\n/g, '&#10;')
    .replace(/\r/g, '&#10;');
}

/**
 * Parse XML attributes inside an opening/self-closing tag's attribute string,
 * preserving exact character offsets relative to `baseOffset` for lossless edits.
 */
export function parseXmlAttrsWithSpans(attrText, baseOffset = 0) {
  const attrs = {};
  const spans = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    const name = m[1];
    const rawValue = m[2];
    const quoteStart = baseOffset + m.index + m[0].indexOf('"');
    const valueStart = quoteStart + 1;
    const valueEnd = valueStart + rawValue.length;
    attrs[name] = decodeXmlEntities(rawValue);
    spans[name] = {
      name,
      rawValue,
      attrStart: baseOffset + m.index,
      attrEnd: baseOffset + m.index + m[0].length,
      valueStart,
      valueEnd,
    };
  }
  return { attrs, spans };
}

/**
 * Minimal balanced-tag XML tree scanner that records exact source offsets
 * (`start`, `end`, `openTagEnd`, `innerStart`, `innerEnd`) for every element.
 */
export function parseXmlElementTree(xml) {
  if (typeof xml !== 'string') throw fail('DRAFT_XML_INVALID', 'XML content must be a string');
  const tagRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[^<>"]*?(?:"[^"]*"|'[^']*'))*\s*)(\/?)>/g;
  const root = { tag: '#document', attrs: {}, attrSpans: {}, children: [], start: 0, end: xml.length, innerStart: 0, innerEnd: xml.length };
  const stack = [root];
  let m;
  while ((m = tagRe.exec(xml)) !== null) {
    const full = m[0];
    if (full.startsWith('<!--') || full.startsWith('<?')) continue;
    if (m[1]) {
      // Closing tag
      const closeName = m[1];
      const top = stack[stack.length - 1];
      if (stack.length > 1 && top.tag === closeName) {
        top.innerEnd = m.index;
        top.end = m.index + full.length;
        stack.pop();
      }
      continue;
    }
    const tag = m[2];
    const attrText = m[3] || '';
    const selfClosing = m[4] === '/';
    const attrBase = m.index + 1 + tag.length;
    const { attrs, spans } = parseXmlAttrsWithSpans(attrText, attrBase);
    const node = {
      tag,
      attrs,
      attrSpans: spans,
      children: [],
      start: m.index,
      openTagEnd: m.index + full.length,
      innerStart: m.index + full.length,
      innerEnd: selfClosing ? m.index + full.length : m.index + full.length,
      end: m.index + full.length,
      selfClosing,
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

function parseFiniteNum(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseBoolAttr(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim().toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return null;
}

export function extractSelectionManifest(selectionIndex) {
  if (typeof selectionIndex !== 'string' || !selectionIndex) return null;
  const m = /\bmanifest=([0-9a-fA-F]{16,128})\b/.exec(selectionIndex);
  return m ? m[1] : null;
}

const KNOWN_SEGMENT_TAGS = new Set(['video', 'image', 'audio', 'text']);
const RESERVED_NON_EDITABLE_TAGS = new Set(['subtitle', 'lyrics', 'sticker', 'compound_clip', 'effect', 'filter', 'transition']);

/**
 * Parse a blueprint XML snapshot + workspace maps into a structured inspection result.
 * Strictly distinguishes direct fields, derived fields, and unknown fields/nodes.
 */
export function parseBlueprintDraft({
  xml,
  idMap = [],
  resourceMap = [],
  selectionIndex = null,
  blueprintMeta = null,
  draftInfoHash = null,
  canonicalDraftInfoPath = null,
  canonicalSource = null,
  timelineId = null,
  projectId = null,
  draftDir = null,
  sessionRevision = null,
} = {}) {
  const doc = parseXmlElementTree(xml);
  const sliderValueUnit = /<!--\s*lyra:effect-slider-values=engine\b/i.test(xml) ? 'engine' : 'panel';
  const draftEl = doc.children.find((c) => c.tag === 'draft');
  if (!draftEl) throw fail('DRAFT_XML_INVALID', 'Missing <draft> root element in blueprint XML');

  const idByXmlId = new Map();
  const xmlBySegId = new Map();
  if (Array.isArray(idMap)) {
    for (const entry of idMap) {
      if (entry && typeof entry.xml_id === 'string' && typeof entry.seg_id === 'string') {
        idByXmlId.set(entry.xml_id, entry.seg_id);
        xmlBySegId.set(entry.seg_id, entry.xml_id);
      }
    }
  }

  const resourceByRef = new Map();
  if (Array.isArray(resourceMap)) {
    for (const entry of resourceMap) {
      if (entry && typeof entry.asset_id === 'string') {
        resourceByRef.set(entry.asset_id, entry);
      }
    }
  }

  const width = parseFiniteNum(draftEl.attrs.width);
  const height = parseFiniteNum(draftEl.attrs.height);
  const segments = [];
  const counts = { video: 0, image: 0, audio: 0, text: 0, subtitle: 0, other: 0 };
  const resourceUsages = new Map();
  const unknownNodes = [];

  let mainCursorMs = 0;
  let mainDurationReliable = true;
  let maxEndMs = 0;

  for (const containerEl of draftEl.children) {
    const container = containerEl.tag;
    if (container !== 'main' && container !== 'multi') {
      unknownNodes.push({ container, tag: container, attrs: { ...containerEl.attrs }, reason: 'unrecognized top-level container under <draft>' });
      continue;
    }

    containerEl.children.forEach((node, order) => {
      const tag = node.tag;
      const xmlId = node.attrs.id ?? null;
      const segId = xmlId ? (idByXmlId.get(xmlId) ?? null) : null;
      const assetRef = node.attrs.ref ?? null;
      const resource = assetRef ? (resourceByRef.get(assetRef) ?? null) : null;

      const timeEl = node.children.find((c) => c.tag === 'time') || null;
      const transformEl = node.children.find((c) => c.tag === 'transform') || null;
      const contentEl = node.children.find((c) => c.tag === 'content') || null;
      const templateEl = node.children.find((c) => c.tag === 'template') || null;
      const keywordEls = node.children.filter((c) => c.tag === 'keyword');
      const bgEl = node.children.find((c) => c.tag === 'text_background') || null;
      const fadeEl = node.children.find((c) => c.tag === 'fade') || null;
      const keyframesEl = node.children.find((c) => c.tag === 'keyframes') || null;
      const transition = (tag === 'video' || tag === 'image')
        ? extractTransitionFromNode(node, { resourceByRef, idByXmlId })
        : null;
      const adjust = (tag === 'video' || tag === 'image')
        ? extractAdjustFromNode(node, { readOnlyHost: false })
        : null;
      const localFilters = (tag === 'video' || tag === 'image')
        ? extractLocalFiltersFromNode(node, { resourceByRef, hostSegId: segId, hostXmlId: xmlId, sliderValueUnit })
        : [];
      const localEffects = (tag === 'video' || tag === 'image')
        ? extractLocalEffectsFromNode(node, { resourceByRef, hostSegId: segId, hostXmlId: xmlId, sliderValueUnit })
        : [];

      const directStartMs = parseFiniteNum(timeEl?.attrs.start);
      const directDurationMs = parseFiniteNum(timeEl?.attrs.duration);
      const materialStartMs = parseFiniteNum(timeEl?.attrs.material_start);
      const speed = parseFiniteNum(timeEl?.attrs.speed);

      const unknown = [];
      let startMs = null;
      let endMs = null;
      let timingSource = 'direct';

      if (container === 'main') {
        if (speed !== null && speed !== 1) {
          unknown.push({ field: 'speed', value: speed, reason: 'non-1x playback speed on main track is not derived in R1' });
          mainDurationReliable = false;
        }
        if (directStartMs !== null) {
          startMs = directStartMs;
          timingSource = 'direct';
        } else if (mainDurationReliable) {
          startMs = mainCursorMs;
          timingSource = 'derived';
        } else {
          unknown.push({ field: 'startMs', reason: 'cannot derive sequential main startMs after non-standard clip' });
        }
        if (startMs !== null && directDurationMs !== null) {
          endMs = startMs + directDurationMs;
          mainCursorMs = Math.max(mainCursorMs, endMs);
        } else if (directDurationMs === null) {
          mainDurationReliable = false;
          unknown.push({ field: 'durationMs', reason: 'missing explicit duration on <time>' });
        }
      } else {
        startMs = directStartMs;
        if (startMs !== null && directDurationMs !== null) {
          endMs = startMs + directDurationMs;
        } else {
          if (startMs === null) unknown.push({ field: 'startMs', reason: 'missing explicit start on multi-track <time>' });
          if (directDurationMs === null) unknown.push({ field: 'durationMs', reason: 'missing explicit duration on multi-track <time>' });
        }
      }

      if (endMs !== null && endMs > maxEndMs) maxEndMs = endMs;

      if (!KNOWN_SEGMENT_TAGS.has(tag) && tag !== 'subtitle') {
        unknown.push({
          field: 'segmentType',
          value: tag,
          reason: RESERVED_NON_EDITABLE_TAGS.has(tag)
            ? `segment <${tag}> is preserved read-only`
            : `unrecognized segment tag <${tag}>`,
        });
      }

      if (transformEl) {
        const hasAnchorExpr = Object.keys(transformEl.attrs).some((k) => k.startsWith('padding_') || k.startsWith('anchor'));
        if (hasAnchorExpr) {
          unknown.push({ field: 'transform', value: { ...transformEl.attrs }, reason: 'complex padding/anchor transform is preserved as raw attributes' });
        }
      }

      const subs = contentEl
        ? contentEl.children.filter((c) => c.tag === 'sub').map((subNode, idx) => ({
            index: idx,
            text: subNode.attrs.text ?? null,
            color: subNode.attrs.color ?? null,
            size: parseFiniteNum(subNode.attrs.size),
            alpha: parseFiniteNum(subNode.attrs.text_alpha),
            bold: parseBoolAttr(subNode.attrs.text_bold),
            italic: parseBoolAttr(subNode.attrs.text_italic),
            underline: parseBoolAttr(subNode.attrs.text_underline),
            outlineColor: subNode.attrs.text_outline_color ?? null,
            outlineWidth: parseFiniteNum(subNode.attrs.text_outline_width),
            fontRef: subNode.attrs.font_ref ?? null,
            rangeStart: parseFiniteNum(subNode.attrs.range_start),
            rangeEnd: parseFiniteNum(subNode.attrs.range_end),
            rawAttrs: { ...subNode.attrs },
          }))
        : [];

      const hasTemplate = Boolean(templateEl);
      const hasKeywords = keywordEls.length > 0;
      const hasRangeStyles = subs.some((s) => s.rangeStart !== null || s.rangeEnd !== null);
      const textSubs = subs.filter((s) => typeof s.text === 'string');
      const isTextLike = tag === 'text' || tag === 'subtitle' || tag === 'lyrics';
      // Range-only <sub> nodes (no `text` attr) must NOT emit blank lines.
      const plainText = textSubs.length === 1
        ? textSubs[0].text
        : (textSubs.length > 0 ? textSubs.map((s) => s.text).join('\n') : null);
      const editablePlainText = tag === 'text' && !hasTemplate && subs.length === 1 && !hasRangeStyles && typeof subs[0].text === 'string';
      const editablePlainSubtitle = tag === 'subtitle' && !hasTemplate && !hasKeywords && subs.length === 1 && !hasRangeStyles && typeof subs[0].text === 'string';
      let editRejectionReason = null;
      if (tag === 'subtitle' && !editablePlainSubtitle) {
        if (hasTemplate) editRejectionReason = 'subtitle uses <template>';
        else if (hasKeywords) editRejectionReason = 'subtitle contains <keyword> highlights';
        else if (hasRangeStyles) editRejectionReason = 'subtitle uses range_start/range_end rich styles';
        else if (subs.length !== 1) editRejectionReason = `subtitle has ${subs.length} <sub> elements`;
        else editRejectionReason = 'subtitle <sub> missing text attribute';
      }

      if (tag === 'text') counts.text++;
      else if (tag === 'subtitle') counts.subtitle++;
      else if (tag === 'video') counts.video++;
      else if (tag === 'image') counts.image++;
      else if (tag === 'audio') counts.audio++;
      else counts.other++;

      if (assetRef) {
        const prev = resourceUsages.get(assetRef) || {
          assetRef,
          type: resource?.type ?? tag,
          path: resource?.path ?? null,
          lyraResource: resource?.lyra_resource ?? null,
          title: resource?.title ?? null,
          metadata: resource?.metadata ?? null,
          segmentIds: [],
          xmlIds: [],
        };
        if (segId) prev.segmentIds.push(segId);
        if (xmlId) prev.xmlIds.push(xmlId);
        resourceUsages.set(assetRef, prev);
      }

      const segment = {
        type: tag,
        xmlId,
        segId,
        container,
        order,
        trackRef: node.attrs.track ?? null,
        startMs,
        endMs,
        durationMs: directDurationMs,
        durationUs: directDurationMs !== null ? Math.round(directDurationMs * 1000) : null,
        materialStartMs,
        speed,
        timingSource,
        assetRef,
        assetPath: resource?.path ?? null,
        volume: parseFiniteNum(node.attrs.volume),
        fade: fadeEl ? { inMs: parseFiniteNum(fadeEl.attrs.in), outMs: parseFiniteNum(fadeEl.attrs.out) } : null,
        keyframeCount: keyframesEl ? keyframesEl.children.filter((c) => c.tag === 'keyframe').length : 0,
        keyframes: keyframesEl
          ? keyframesEl.children
              .filter((c) => c.tag === 'keyframe')
              .map((kf) => ({
                timeMs: parseFiniteNum(kf.attrs.time),
                volume: parseFiniteNum(kf.attrs.volume),
                volumeDb: parseFiniteNum(kf.attrs.volume_db),
                alpha: parseFiniteNum(kf.attrs.alpha),
                x: parseFiniteNum(kf.attrs.x),
                y: parseFiniteNum(kf.attrs.y),
                scale: parseFiniteNum(kf.attrs.scale),
                rotation: parseFiniteNum(kf.attrs.rotation),
                rawAttrs: { ...kf.attrs },
              }))
          : [],
        transform: transformEl ? { ...transformEl.attrs } : null,
        ...(tag === 'video' || tag === 'image' ? { transition, adjust, localFilters, localEffects } : {}),
        ...(isTextLike ? {
          text: plainText,
          subCount: subs.length,
          subs,
          hasTemplate,
          hasKeywords,
          hasRangeStyles,
          editablePlainText,
          editablePlainSubtitle,
          ...(editRejectionReason ? { editRejectionReason } : {}),
          ...(tag === 'subtitle' ? { group: 'unknown' } : {}),
          style: {
            alignment: node.attrs.text_alignment ?? null,
            typesetting: node.attrs.text_typesetting ?? null,
            fontRef: node.attrs.font_ref ?? subs[0]?.fontRef ?? null,
            letterSpacing: parseFiniteNum(node.attrs.letter_spacing),
            lineSpacing: parseFiniteNum(node.attrs.line_spacing),
            shadow: parseBoolAttr(node.attrs.text_shadow),
            shadowColor: node.attrs.text_shadow_color ?? null,
            shadowAlpha: parseFiniteNum(node.attrs.text_shadow_alpha),
            shadowAngle: parseFiniteNum(node.attrs.text_shadow_angle),
            shadowDistance: parseFiniteNum(node.attrs.text_shadow_distance),
            shadowSmoothing: parseFiniteNum(node.attrs.text_shadow_smoothing),
            color: subs[0]?.color ?? null,
            size: subs[0]?.size ?? null,
            bold: subs[0]?.bold ?? null,
            italic: subs[0]?.italic ?? null,
            underline: subs[0]?.underline ?? null,
            alpha: subs[0]?.alpha ?? null,
            outlineColor: subs[0]?.outlineColor ?? null,
            outlineWidth: subs[0]?.outlineWidth ?? null,
            background: bgEl ? { ...bgEl.attrs } : null,
          },
        } : {}),
        locator: {
          segId,
          xmlId,
          type: tag,
          container,
          order,
        },
        unknown,
      };
      segments.push(segment);
    });
  }

  // Include any resource_map entries not referenced by active segments as well.
  for (const [assetRef, entry] of resourceByRef.entries()) {
    if (!resourceUsages.has(assetRef)) {
      resourceUsages.set(assetRef, {
        assetRef,
        type: entry.type ?? null,
        path: entry.path ?? null,
        lyraResource: entry.lyra_resource ?? null,
        title: entry.title ?? null,
        metadata: entry.metadata ?? null,
        segmentIds: [],
        xmlIds: [],
      });
    }
  }

  const { cutpoints, transitions } = buildCutpointsAndTransitions(segments);
  const standaloneVisual = extractStandaloneVisualNodes(draftEl, { resourceByRef, idByXmlId, sliderValueUnit });
  const localFilterList = segments.flatMap((s) => s.localFilters || []);
  const localEffectList = segments.flatMap((s) => s.localEffects || []);
  const filters = [...localFilterList, ...standaloneVisual.filters];
  const effects = [...localEffectList, ...standaloneVisual.effects];
  const adjustments = standaloneVisual.adjustments;
  const manifest = extractSelectionManifest(selectionIndex);
  const totalDurationMs = maxEndMs;
  const normalizedHash = typeof draftInfoHash === 'string' && draftInfoHash.trim() ? draftInfoHash.trim() : null;
  const tbNum = Number(blueprintMeta?.frame_rate_numerator ?? blueprintMeta?.frameRateNumerator);
  const tbDen = Number(blueprintMeta?.frame_rate_denominator ?? blueprintMeta?.frameRateDenominator);
  const tbValid = Number.isInteger(tbNum) && tbNum > 0 && Number.isInteger(tbDen) && tbDen > 0;
  const timebase = {
    verified: tbValid,
    frameRateNumerator: tbValid ? tbNum : null,
    frameRateDenominator: tbValid ? tbDen : null,
    fps: tbValid ? (tbNum / tbDen) : null,
    fraction: tbValid ? `${tbNum}/${tbDen}` : null,
    frameDurationMs: tbValid ? (1000 * tbDen / tbNum) : null,
    source: tbValid ? 'blueprint_json' : 'unavailable',
  };

  return {
    projectId,
    draftDir,
    timelineId,
    canvas: {
      width,
      height,
      source: width !== null && height !== null ? 'direct' : 'unknown',
    },
    timebase,
    timing: {
      unit: 'ms',
      usPerMs: 1000,
      mainDurationMs: mainDurationReliable ? mainCursorMs : null,
      durationMs: totalDurationMs,
      durationUs: Math.round(totalDurationMs * 1000),
      source: 'derived',
      reliable: mainDurationReliable,
    },
    sessionRevision,
    state: {
      draftInfoHash: normalizedHash,
      manifest,
      stateHash: normalizedHash,
      verifiable: Boolean(normalizedHash),
      stateSource: normalizedHash ? 'canonical_draft_info_sha256' : 'unavailable',
      canonicalDraftInfoPath,
      canonicalSource: canonicalSource || (normalizedHash ? 'unknown' : null),
    },
    counts: {
      total: segments.length,
      ...counts,
      transition: transitions.length,
      filter: filters.length,
      effect: effects.length,
      adjustment: adjustments.length,
    },
    cutpoints,
    transitions,
    filters,
    effects,
    adjustments,
    resources: Array.from(resourceUsages.values()).map((r) => ({
      ...r,
      usageCount: r.xmlIds.length,
    })),
    segments,
    unknownNodes,
  };
}

/**
 * Resolve and validate a single editable plain-text segment from a parsed draft.
 * Prefers stable segId (via id_map.json), supports xmlId, rejects ambiguous text-only matches,
 * non-text targets (subtitle/lyrics), templates, multi-sub rich text, and stale expectedText.
 */
export function resolvePlainTextTarget(parsed, { target, expectedText } = {}) {
  if (!parsed || !Array.isArray(parsed.segments)) {
    throw fail('DRAFT_XML_INVALID', 'Parsed draft is required to resolve text target');
  }
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw fail('INVALID_OPERATIONS', 'update_text.target must be an object with segId, xmlId, or text');
  }
  const { segId, xmlId, text } = target;
  if (!segId && !xmlId && !text) {
    throw fail('INVALID_OPERATIONS', 'update_text.target must specify at least one of segId, xmlId, or text');
  }

  let matched;
  if (segId) {
    const hits = parsed.segments.filter((s) => s.segId === segId);
    if (hits.length === 0) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `No segment found with segId "${segId}"`, { target });
    }
    if (hits.length > 1) {
      throw fail('AMBIGUOUS_TEXT_TARGET', `Multiple segments share segId "${segId}"`, { target, count: hits.length });
    }
    matched = hits[0];
    if (xmlId && matched.xmlId !== xmlId) {
      throw fail('TARGET_LOCATOR_MISMATCH', `Segment segId "${segId}" resolved to xmlId "${matched.xmlId}", not "${xmlId}"`, { target, resolvedXmlId: matched.xmlId });
    }
  } else if (xmlId) {
    const hits = parsed.segments.filter((s) => s.xmlId === xmlId);
    if (hits.length === 0) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `No segment found with xmlId "${xmlId}"`, { target });
    }
    if (hits.length > 1) {
      throw fail('AMBIGUOUS_TEXT_TARGET', `Multiple segments share xmlId "${xmlId}"`, { target, count: hits.length });
    }
    matched = hits[0];
  } else {
    const hits = parsed.segments.filter((s) => (s.type === 'text' || s.type === 'subtitle' || s.type === 'lyrics') && s.text === text);
    if (hits.length === 0) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `No text segment found matching "${text}"`, { target });
    }
    if (hits.length > 1) {
      throw fail('AMBIGUOUS_TEXT_TARGET', `Text "${text}" matched ${hits.length} segments; specify target.segId or target.xmlId to disambiguate`, {
        target,
        candidates: hits.map((h) => ({ segId: h.segId, xmlId: h.xmlId, startMs: h.startMs, durationMs: h.durationMs })),
      });
    }
    matched = hits[0];
  }

  if (matched.type !== 'text') {
    throw fail('UNSUPPORTED_TEXT_TARGET', `Segment ${matched.xmlId || matched.segId} has type <${matched.type}>; R1 update_text only supports plain <text> segments`, {
      target, type: matched.type,
    });
  }
  if (matched.hasTemplate) {
    throw fail('UNSUPPORTED_TEXT_TARGET', `Text segment ${matched.xmlId || matched.segId} uses a <template>; template text editing is not supported in R1`, { target });
  }
  if (matched.subCount !== 1 || matched.hasRangeStyles) {
    throw fail('UNSUPPORTED_RICH_TEXT', `Text segment ${matched.xmlId || matched.segId} has ${matched.subCount} <sub> nodes or range styles; only single-sub plain text is supported`, {
      target, subCount: matched.subCount, hasRangeStyles: matched.hasRangeStyles,
    });
  }
  if (expectedText !== undefined && matched.text !== expectedText) {
    throw fail('TEXT_VALUE_MISMATCH', `Expected text "${expectedText}" on segment ${matched.xmlId || matched.segId}, but found "${matched.text}"`, {
      target, expectedText, actualText: matched.text,
    });
  }
  return matched;
}

const EXPLICIT_TRANSFORM_SIZE_KEYS = [
  'max_width', 'max_height', 'width', 'height', 'scale', 'scale_x', 'scale_y',
  'fit', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom', 'overflow',
];

/**
 * Losslessly update only the `text` attribute of the single `<sub>` inside the
 * targeted `<text id="targetXmlId">` node, leaving all other attributes, styles,
 * and sibling nodes untouched.
 *
 * When `preserveUnboundedTransform` is true (default) and the node's `<transform>`
 * has no explicit size/scale/overflow constraints (because native syncBlueprint
 * omits `-1` max bounds on readback), explicitly re-declares `max_width="-1" max_height="-1"`
 * so JianYing's compiler does not inject default 80%/20% bounds and shrink the text.
 */
export function updatePlainTextInXml(xml, { targetXmlId, expectedText, newText, preserveUnboundedTransform = true } = {}) {
  if (typeof xml !== 'string' || !xml) throw fail('DRAFT_XML_INVALID', 'xml must be a non-empty string');
  if (typeof targetXmlId !== 'string' || !targetXmlId) throw fail('INVALID_OPERATIONS', 'targetXmlId is required');
  if (typeof newText !== 'string' || !newText.length) throw fail('INVALID_OPERATIONS', 'newText must be a non-empty string');

  const doc = parseXmlElementTree(xml);
  const sliderValueUnit = /<!--\s*lyra:effect-slider-values=engine\b/i.test(xml) ? 'engine' : 'panel';
  const draftEl = doc.children.find((c) => c.tag === 'draft');
  if (!draftEl) throw fail('DRAFT_XML_INVALID', 'Missing <draft> root element');

  const allSegments = [];
  for (const container of draftEl.children) {
    if (container.tag === 'main' || container.tag === 'multi') {
      for (const child of container.children) allSegments.push(child);
    }
  }

  const hits = allSegments.filter((node) => node.attrs.id === targetXmlId);
  if (hits.length === 0) {
    throw fail('TARGET_SEGMENT_NOT_FOUND', `Target node id="${targetXmlId}" not found in blueprint XML`, { targetXmlId });
  }
  if (hits.length > 1) {
    throw fail('AMBIGUOUS_TEXT_TARGET', `Multiple nodes share id="${targetXmlId}" in blueprint XML`, { targetXmlId, count: hits.length });
  }
  const node = hits[0];
  if (node.tag !== 'text') {
    throw fail('UNSUPPORTED_TEXT_TARGET', `Node id="${targetXmlId}" is <${node.tag}>, not plain <text>`, { targetXmlId, tag: node.tag });
  }
  if (node.children.some((c) => c.tag === 'template')) {
    throw fail('UNSUPPORTED_TEXT_TARGET', `Text node id="${targetXmlId}" contains <template>`, { targetXmlId });
  }
  const contentNodes = node.children.filter((c) => c.tag === 'content');
  if (contentNodes.length !== 1) {
    throw fail('UNSUPPORTED_RICH_TEXT', `Text node id="${targetXmlId}" must have exactly one <content> child (found ${contentNodes.length})`, { targetXmlId });
  }
  const subNodes = contentNodes[0].children.filter((c) => c.tag === 'sub');
  if (subNodes.length !== 1) {
    throw fail('UNSUPPORTED_RICH_TEXT', `Text node id="${targetXmlId}" has ${subNodes.length} <sub> children; only single-sub plain text is supported`, { targetXmlId, subCount: subNodes.length });
  }
  const sub = subNodes[0];
  if (sub.attrs.range_start !== undefined || sub.attrs.range_end !== undefined) {
    throw fail('UNSUPPORTED_RICH_TEXT', `Text node id="${targetXmlId}" uses range_start/range_end local styling`, { targetXmlId });
  }
  const textSpan = sub.attrSpans.text;
  if (!textSpan) {
    throw fail('UNSUPPORTED_RICH_TEXT', `Text node id="${targetXmlId}" <sub> has no text attribute`, { targetXmlId });
  }
  const previousText = sub.attrs.text;
  if (expectedText !== undefined && previousText !== expectedText) {
    throw fail('TEXT_VALUE_MISMATCH', `Expected text "${expectedText}" on id="${targetXmlId}", got "${previousText}"`, {
      targetXmlId, expectedText, actualText: previousText,
    });
  }

  const edits = [{ start: textSpan.valueStart, end: textSpan.valueEnd, replacement: escapeXmlAttrValue(newText) }];
  let transformPreservedUnbounded = false;
  if (preserveUnboundedTransform) {
    const transformNode = node.children.find((c) => c.tag === 'transform');
    if (transformNode && transformNode.attrs.layout !== 'absolute') {
      const hasExplicitConstraint = EXPLICIT_TRANSFORM_SIZE_KEYS.some((k) => transformNode.attrs[k] !== undefined);
      if (!hasExplicitConstraint) {
        const insertPos = transformNode.selfClosing ? transformNode.openTagEnd - 2 : transformNode.openTagEnd - 1;
        edits.push({ start: insertPos, end: insertPos, replacement: ' max_width="-1" max_height="-1"' });
        transformPreservedUnbounded = true;
      }
    }
  }

  // Apply edits from end to start so character offsets stay exact.
  edits.sort((a, b) => b.start - a.start);
  let updatedXml = xml;
  for (const edit of edits) {
    updatedXml = `${updatedXml.slice(0, edit.start)}${edit.replacement}${updatedXml.slice(edit.end)}`;
  }

  return {
    xml: updatedXml,
    targetXmlId,
    previousText,
    newText,
    transformPreservedUnbounded,
  };
}

function segmentSemanticProjection(seg) {
  return {
    type: seg.type,
    container: seg.container,
    order: seg.order,
    startMs: seg.startMs,
    endMs: seg.endMs,
    durationMs: seg.durationMs,
    materialStartMs: seg.materialStartMs,
    speed: seg.speed,
    assetRef: seg.assetRef,
    assetPath: seg.assetPath,
    volume: seg.volume,
    fade: seg.fade,
    keyframeCount: seg.keyframeCount,
    text: seg.text ?? null,
    subCount: seg.subCount ?? null,
    style: seg.style ?? null,
    transform: seg.transform ?? null,
    transition: seg.transition ?? null,
    adjust: seg.adjust ?? null,
    localFilters: seg.localFilters ?? null,
    localEffects: seg.localEffects ?? null,
  };
}

/** Compute per-segment semantic diff between two `parseBlueprintDraft` snapshots. */
export function diffDraftSegments(beforeParsed, afterParsed) {
  const keyOf = (seg, idx) => seg.segId || seg.xmlId || `${seg.container}:${seg.type}:${idx}`;
  const beforeMap = new Map();
  const afterMap = new Map();
  (beforeParsed?.segments || []).forEach((s, i) => beforeMap.set(keyOf(s, i), s));
  (afterParsed?.segments || []).forEach((s, i) => afterMap.set(keyOf(s, i), s));

  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  for (const [key, beforeSeg] of beforeMap.entries()) {
    const afterSeg = afterMap.get(key);
    if (!afterSeg) {
      removed.push({ key, segId: beforeSeg.segId, xmlId: beforeSeg.xmlId, type: beforeSeg.type, before: segmentSemanticProjection(beforeSeg) });
      continue;
    }
    const bProj = segmentSemanticProjection(beforeSeg);
    const aProj = segmentSemanticProjection(afterSeg);
    const fieldDiffs = {};
    for (const field of Object.keys(bProj)) {
      if (JSON.stringify(bProj[field]) !== JSON.stringify(aProj[field])) {
        fieldDiffs[field] = { before: bProj[field], after: aProj[field] };
      }
    }
    const idChanged = beforeSeg.xmlId !== afterSeg.xmlId;
    if (Object.keys(fieldDiffs).length > 0) {
      changed.push({
        key,
        segId: afterSeg.segId,
        beforeXmlId: beforeSeg.xmlId,
        afterXmlId: afterSeg.xmlId,
        xmlIdChanged: idChanged,
        type: afterSeg.type,
        fields: fieldDiffs,
      });
    } else {
      unchanged.push({
        key,
        segId: afterSeg.segId,
        beforeXmlId: beforeSeg.xmlId,
        afterXmlId: afterSeg.xmlId,
        xmlIdChanged: idChanged,
        type: afterSeg.type,
      });
    }
  }

  for (const [key, afterSeg] of afterMap.entries()) {
    if (!beforeMap.has(key)) {
      added.push({ key, segId: afterSeg.segId, xmlId: afterSeg.xmlId, type: afterSeg.type, after: segmentSemanticProjection(afterSeg) });
    }
  }

  const veDiff = diffDraftVisualEffects(beforeParsed, afterParsed);
  return {
    added,
    removed,
    changed,
    unchanged,
    transitions: diffDraftTransitions(beforeParsed, afterParsed),
    adjustments: diffDraftAdjustments(beforeParsed, afterParsed),
    filters: veDiff.filters,
    effects: veDiff.effects,
    summary: {
      beforeCount: beforeMap.size,
      afterCount: afterMap.size,
      addedCount: added.length,
      removedCount: removed.length,
      changedCount: changed.length,
      unchangedCount: unchanged.length,
    },
  };
}

/** Filter and/or paginate a parsed draft inspection result while preserving stateHash. */
export function filterDraftInspection(parsed, { onlySubtitles = false, startMs, endMs, offset = 0, limit } = {}) {
  let list = parsed.segments;
  if (onlySubtitles) list = list.filter((s) => s.type === 'subtitle');
  if (startMs !== undefined) list = list.filter((s) => s.endMs === null || s.endMs > startMs);
  if (endMs !== undefined) list = list.filter((s) => s.startMs === null || s.startMs < endMs);
  const totalMatched = list.length;
  const start = Math.max(0, offset);
  const sliced = limit !== undefined ? list.slice(start, start + limit) : list.slice(start);
  return {
    ...parsed,
    segments: sliced,
    ...(onlySubtitles || startMs !== undefined || endMs !== undefined || offset > 0 || limit !== undefined ? {
      pagination: {
        onlySubtitles: Boolean(onlySubtitles),
        ...(startMs !== undefined ? { startMs } : {}),
        ...(endMs !== undefined ? { endMs } : {}),
        offset: start,
        limit: limit ?? null,
        totalMatched,
        returnedCount: sliced.length,
        hasMore: start + sliced.length < totalMatched,
        stateHash: parsed.state?.stateHash ?? null,
      },
    } : {}),
  };
}
