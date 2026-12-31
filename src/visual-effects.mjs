// Pure XML parser, dynamic slider validator, span-preserving mutator, and differ
// for native JianYing <filter>, <effect>, <slider_params>, and read-only <adjustment>.
// Zero I/O, fully offline-testable.

import { BlueprintKitError } from './errors.mjs';
import { escapeXmlAttrValue, parseXmlElementTree } from './draft-xml.mjs';
import { extractPlatformIdFromLyraResource } from './native-catalog.mjs';
import { extractAdjustFromNode } from './color-adjustment.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

function parseFiniteNum(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function formatNum(v) {
  if (Number.isInteger(v)) return String(v);
  return String(Math.round(v * 1000) / 1000);
}

function resolveResourceInfo(assetRef, resourceByRef) {
  const res = assetRef ? (resourceByRef.get(assetRef) ?? null) : null;
  const rawId = typeof res?.resource_id === 'string' && res.resource_id.trim() ? res.resource_id.trim() : null;
  const lyraResource = typeof res?.lyra_resource === 'string' ? res.lyra_resource : null;
  const platformResourceId = rawId || extractPlatformIdFromLyraResource(lyraResource);
  return {
    resourceType: res?.type ?? null,
    platformResourceId,
    lyraResource,
    title: res?.title ?? null,
    declaredSliderParams: Array.isArray(res?.metadata?.slider_params) ? res.metadata.slider_params : [],
  };
}

function extractSliderParams(node) {
  const spNode = (node.children || []).find((c) => c.tag === 'slider_params') || null;
  if (!spNode) return {};
  const out = {};
  for (const [k, v] of Object.entries(spNode.attrs || {})) {
    const n = parseFiniteNum(v);
    out[k] = n !== null ? n : v;
  }
  return out;
}

/**
 * Convert readback slider params to panel units using ONLY the bound resource's
 * real declared `valueRange` and `engineValueRange`. Never guesses `* 100`.
 */
export function convertSliderParamsToPanel(rawSliderParams, sliderValueUnit = 'panel', declaredSliderParams = [], { resourceId = null } = {}) {
  const entries = Object.entries(rawSliderParams || {});
  if (entries.length === 0) return {};
  if (sliderValueUnit !== 'engine') {
    return validateSliderParamsAgainstMetadata(rawSliderParams, declaredSliderParams, { resourceId });
  }
  const declaredByKey = new Map();
  for (const sp of declaredSliderParams || []) {
    if (sp && typeof sp.key === 'string' && sp.key.trim()) declaredByKey.set(sp.key.trim(), sp);
  }
  const panelOut = {};
  for (const [key, val] of entries) {
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw fail('UNVERIFIED_SLIDER_UNIT_CONVERSION', `Engine slider value for "${key}" is not finite (${JSON.stringify(val)})`, { key, resourceId });
    }
    const spec = declaredByKey.get(key);
    const pRange = Array.isArray(spec?.valueRange) ? spec.valueRange : (Array.isArray(spec?.value_range) ? spec.value_range : null);
    const eRange = Array.isArray(spec?.engineValueRange) ? spec.engineValueRange : (Array.isArray(spec?.engine_value_range) ? spec.engine_value_range : null);
    if (!pRange || pRange.length !== 2 || !eRange || eRange.length !== 2 || !Number.isFinite(pRange[0]) || !Number.isFinite(pRange[1]) || !Number.isFinite(eRange[0]) || !Number.isFinite(eRange[1]) || eRange[1] === eRange[0]) {
      throw fail('UNVERIFIED_SLIDER_UNIT_CONVERSION', `Cannot convert engine-unit slider "${key}" for resource ${resourceId || 'unknown'} without both declared valueRange and engineValueRange`, { key, resourceId });
    }
    const mapped = pRange[0] + ((val - eRange[0]) / (eRange[1] - eRange[0])) * (pRange[1] - pRange[0]);
    const rounded = Math.round(mapped * 1000) / 1000;
    panelOut[key] = Object.is(rounded, -0) ? 0 : rounded;
  }
  return panelOut;
}

/**
 * Strictly validate effect/filter slider params against the EXACT bound resource's
 * declared `metadata.slider_params`. Never guesses keys or accepts unverified `intensity`.
 */
export function validateSliderParamsAgainstMetadata(sliderParams, declaredSliderParams = [], { resourceId = null } = {}) {
  if (sliderParams === undefined || sliderParams === null) return {};
  if (typeof sliderParams !== 'object' || Array.isArray(sliderParams)) {
    throw fail('INVALID_OPERATIONS', 'sliderParams must be a plain object mapping declared slider keys to numbers');
  }
  const entries = Object.entries(sliderParams);
  if (entries.length === 0) return {};

  const declaredByKey = new Map();
  for (const sp of declaredSliderParams) {
    if (sp && typeof sp.key === 'string' && sp.key.trim()) {
      declaredByKey.set(sp.key.trim(), sp);
    }
  }

  const normalized = {};
  for (const [key, val] of entries) {
    if (!declaredByKey.has(key)) {
      const avail = [...declaredByKey.keys()];
      throw fail('UNDECLARED_SLIDER_PARAM', `Slider parameter "${key}" is not declared by resource ${resourceId || 'unknown'} (declared: ${avail.length ? avail.join(', ') : 'none'})`, {
        key,
        resourceId,
        declaredKeys: avail,
      });
    }
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw fail('INVALID_OPERATIONS', `sliderParams.${key} must be a finite number (got ${JSON.stringify(val)})`, { key });
    }
    const spec = declaredByKey.get(key);
    const range = Array.isArray(spec.valueRange) ? spec.valueRange : (Array.isArray(spec.value_range) ? spec.value_range : null);
    if (range && range.length === 2 && Number.isFinite(range[0]) && Number.isFinite(range[1])) {
      if (val < range[0] || val > range[1]) {
        throw fail('SLIDER_VALUE_OUT_OF_RANGE', `sliderParams.${key} (${val}) must be within [${range[0]}, ${range[1]}]`, {
          key, value: val, min: range[0], max: range[1], resourceId,
        });
      }
    }
    normalized[key] = Object.is(val, -0) ? 0 : val;
  }
  return normalized;
}

/** Extract clip-local <filter> children from a <video>/<image> node. */
export function extractLocalFiltersFromNode(node, { resourceByRef = new Map(), hostSegId = null, hostXmlId = null, sliderValueUnit = 'panel' } = {}) {
  return (node.children || [])
    .filter((c) => c.tag === 'filter')
    .map((f, instanceIndex) => {
      const assetRef = f.attrs.ref ?? null;
      const ri = resolveResourceInfo(assetRef, resourceByRef);
      const hasKeyframes = (f.children || []).some((c) => c.tag === 'keyframes');
      const timeEl = (f.children || []).find((c) => c.tag === 'time') || null;
      const startMs = parseFiniteNum(timeEl?.attrs.start);
      const durationMs = parseFiniteNum(timeEl?.attrs.duration);
      const endMs = startMs !== null && durationMs !== null ? startMs + durationMs : null;
      const rawSliderParams = extractSliderParams(f);
      return {
        scope: 'clip',
        ...(f.attrs.id ? { segId: f.attrs.id } : {}),
        hostSegId,
        hostXmlId,
        instanceIndex,
        assetRef,
        platformResourceId: ri.platformResourceId,
        lyraResource: ri.lyraResource,
        title: ri.title,
        resourceType: ri.resourceType ?? 'filter',
        ...(startMs !== null ? { startMs } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
        ...(endMs !== null ? { endMs } : {}),
        intensity: parseFiniteNum(f.attrs.intensity),
        sliderParams: rawSliderParams,
        rawSliderParams,
        sliderValueUnit,
        hasKeyframes,
        editable: !hasKeyframes,
        ...(hasKeyframes ? { editRejectionReason: '<filter> contains <keyframes>' } : {}),
      };
    });
}

/** Extract clip-local <effect> children from a <video>/<image> node. */
export function extractLocalEffectsFromNode(node, { resourceByRef = new Map(), hostSegId = null, hostXmlId = null, sliderValueUnit = 'panel' } = {}) {
  return (node.children || [])
    .filter((c) => c.tag === 'effect')
    .map((e, instanceIndex) => {
      const assetRef = e.attrs.ref ?? null;
      const ri = resolveResourceInfo(assetRef, resourceByRef);
      const hasKeyframes = (e.children || []).some((c) => c.tag === 'keyframes');
      const timeEl = (e.children || []).find((c) => c.tag === 'time') || null;
      const startMs = parseFiniteNum(timeEl?.attrs.start);
      const durationMs = parseFiniteNum(timeEl?.attrs.duration);
      const endMs = startMs !== null && durationMs !== null ? startMs + durationMs : null;
      const rawSliderParams = extractSliderParams(e);
      return {
        scope: 'clip',
        ...(e.attrs.id ? { segId: e.attrs.id } : {}),
        hostSegId,
        hostXmlId,
        instanceIndex,
        assetRef,
        platformResourceId: ri.platformResourceId,
        lyraResource: ri.lyraResource,
        title: ri.title,
        resourceType: ri.resourceType ?? 'effect',
        ...(startMs !== null ? { startMs } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
        ...(endMs !== null ? { endMs } : {}),
        sliderParams: rawSliderParams,
        rawSliderParams,
        sliderValueUnit,
        hasKeyframes,
        editable: !hasKeyframes,
        ...(hasKeyframes ? { editRejectionReason: '<effect> contains <keyframes>' } : {}),
      };
    });
}

/** Extract standalone <filter>, <effect>, and read-only <adjustment> from <multi>. */
export function extractStandaloneVisualNodes(draftEl, { resourceByRef = new Map(), idByXmlId = new Map(), sliderValueUnit = 'panel' } = {}) {
  const filters = [];
  const effects = [];
  const adjustments = [];
  const multiEl = (draftEl.children || []).find((c) => c.tag === 'multi');
  if (!multiEl) return { filters, effects, adjustments };

  for (const node of multiEl.children || []) {
    const xmlId = node.attrs.id ?? null;
    const segId = xmlId ? (idByXmlId.get(xmlId) ?? null) : null;
    const timeEl = (node.children || []).find((c) => c.tag === 'time') || null;
    const startMs = parseFiniteNum(timeEl?.attrs.start);
    const durationMs = parseFiniteNum(timeEl?.attrs.duration);
    const endMs = startMs !== null && durationMs !== null ? startMs + durationMs : null;

    if (node.tag === 'filter') {
      const assetRef = node.attrs.ref ?? null;
      const ri = resolveResourceInfo(assetRef, resourceByRef);
      filters.push({
        scope: 'range',
        segId,
        xmlId,
        trackRef: node.attrs.track ?? null,
        startMs,
        endMs,
        durationMs,
        assetRef,
        platformResourceId: ri.platformResourceId,
        lyraResource: ri.lyraResource,
        title: ri.title,
        resourceType: ri.resourceType ?? 'filter',
        intensity: parseFiniteNum(node.attrs.intensity),
        sliderParams: extractSliderParams(node),
        editable: true,
      });
    } else if (node.tag === 'effect') {
      const assetRef = node.attrs.ref ?? null;
      const ri = resolveResourceInfo(assetRef, resourceByRef);
      const rawSliderParams = extractSliderParams(node);
      effects.push({
        scope: 'range',
        segId,
        xmlId,
        trackRef: node.attrs.track ?? null,
        applyType: node.attrs.apply_type ?? null,
        zOrder: parseFiniteNum(node.attrs.z_order),
        startMs,
        endMs,
        durationMs,
        assetRef,
        platformResourceId: ri.platformResourceId,
        lyraResource: ri.lyraResource,
        title: ri.title,
        resourceType: ri.resourceType ?? 'effect',
        sliderParams: rawSliderParams,
        rawSliderParams,
        sliderValueUnit,
        editable: true,
      });
    } else if (node.tag === 'adjustment') {
      const innerFilter = (node.children || []).find((c) => c.tag === 'filter') || null;
      const innerSmart = (node.children || []).find((c) => c.tag === 'smart_color') || null;
      adjustments.push({
        scope: 'adjustment_readonly',
        segId,
        xmlId,
        trackRef: node.attrs.track ?? null,
        startMs,
        endMs,
        durationMs,
        readOnly: true,
        editable: false,
        editRejectionReason: 'standalone <adjustment> is read-only',
        adjust: extractAdjustFromNode(node, { readOnlyHost: true }),
        filter: innerFilter ? {
          assetRef: innerFilter.attrs.ref ?? null,
          intensity: parseFiniteNum(innerFilter.attrs.intensity),
        } : null,
        smartColor: innerSmart ? { intensity: parseFiniteNum(innerSmart.attrs.intensity) } : null,
      });
    }
  }
  return { filters, effects, adjustments };
}

function buildSliderParamsXml(sliderParams) {
  const entries = Object.entries(sliderParams || {});
  if (entries.length === 0) return '';
  const attrs = entries.map(([k, v]) => `${k}="${escapeXmlAttrValue(formatNum(v))}"`).join(' ');
  return `<slider_params ${attrs} />`;
}

/**
 * Apply span-preserving <filter> / <effect> mutations to blueprint XML.
 * Supported mutations:
 *   clip filter:   { kind:'filter', scope:'clip', action:'add'|'update'|'remove', hostXmlId, instanceIndex?, assetRef?, intensity?, sliderParams? }
 *   range filter:  { kind:'filter', scope:'range', action:'add'|'update'|'remove', xmlId, assetRef?, intensity?, startMs?, durationMs?, sliderParams? }
 *   clip effect:   { kind:'effect', scope:'clip', action:'add'|'update'|'remove', hostXmlId, instanceIndex?, assetRef?, sliderParams? }
 *   range effect:  { kind:'effect', scope:'range', action:'add'|'update'|'remove', xmlId, assetRef?, applyType?, startMs?, durationMs?, sliderParams? }
 */
export function applyVisualEffectXmlMutations(xml, mutations) {
  if (typeof xml !== 'string' || !xml) throw fail('DRAFT_XML_INVALID', 'xml must be a non-empty string');
  if (!Array.isArray(mutations) || mutations.length === 0) return { xml, appliedCount: 0 };

  const doc = parseXmlElementTree(xml);
  const draftEl = doc.children.find((c) => c.tag === 'draft');
  if (!draftEl) throw fail('DRAFT_XML_INVALID', 'Missing <draft> root element');
  const multiEl = draftEl.children.find((c) => c.tag === 'multi') || null;

  const hostNodeById = new Map();
  for (const container of draftEl.children) {
    if (container.tag !== 'main' && container.tag !== 'multi') continue;
    for (const child of container.children) {
      if (child.attrs?.id) hostNodeById.set(child.attrs.id, child);
    }
  }

  const edits = [];
  const multiAdditions = [];

  for (const mut of mutations) {
    const tag = mut.kind; // 'filter' | 'effect'
    if (tag !== 'filter' && tag !== 'effect') throw fail('INVALID_OPERATIONS', `Unknown visual effect kind: ${String(tag)}`);

    if (mut.scope === 'clip') {
      const host = hostNodeById.get(mut.hostXmlId);
      if (!host) throw fail('TARGET_SEGMENT_NOT_FOUND', `Host segment id="${mut.hostXmlId}" not found`, { hostXmlId: mut.hostXmlId });
      if (host.tag === 'adjustment') throw fail('READONLY_ADJUSTMENT', 'Standalone <adjustment> is read-only', { hostXmlId: mut.hostXmlId });
      if (host.tag !== 'video' && host.tag !== 'image') throw fail('UNSUPPORTED_VISUAL_TARGET', `Clip ${tag} requires <video> or <image> (got <${host.tag}>)`);

      if (mut.action === 'add') {
        if (host.selfClosing) throw fail('VISUAL_XML_INVALID', `Cannot insert <${tag}> into self-closing <${host.tag}>`);
        const spXml = buildSliderParamsXml(mut.sliderParams);
        const timeXml = (mut.startMs !== undefined && mut.durationMs !== undefined)
          ? `<time start="${escapeXmlAttrValue(formatNum(mut.startMs))}" duration="${escapeXmlAttrValue(formatNum(mut.durationMs))}" />`
          : '';
        const intAttr = tag === 'filter' && mut.intensity !== undefined ? ` intensity="${escapeXmlAttrValue(formatNum(mut.intensity))}"` : '';
        const inner = `${timeXml}${spXml}`;
        const frag = inner
          ? `<${tag} ref="${escapeXmlAttrValue(mut.assetRef)}"${intAttr}>${inner}</${tag}>`
          : `<${tag} ref="${escapeXmlAttrValue(mut.assetRef)}"${intAttr} />`;
        const closeStart = xml.lastIndexOf(`</${host.tag}`, host.end);
        const beforeClose = xml.slice(host.innerStart, closeStart);
        const trailingWs = /\n([ \t]*)$/.exec(beforeClose);
        const parentIndent = trailingWs ? trailingWs[1] : '    ';
        const insertText = trailingWs ? `  ${frag}\n${parentIndent}` : `\n      ${frag}\n${parentIndent}`;
        edits.push({ start: closeStart, end: closeStart, replacement: insertText });
      } else {
        const children = host.children.filter((c) => c.tag === tag);
        const target = children[mut.instanceIndex ?? 0];
        if (!target) throw fail('VISUAL_TARGET_NOT_FOUND', `Clip <${tag}> instance ${mut.instanceIndex ?? 0} not found on "${mut.hostXmlId}"`);
        if (target.children.some((c) => c.tag === 'keyframes')) {
          throw fail('UNSUPPORTED_VISUAL_TARGET', `Clip <${tag}> on "${mut.hostXmlId}" contains <keyframes>`);
        }
        applyNodeUpdateOrRemove(xml, edits, target, mut, tag);
      }
    } else if (mut.scope === 'range') {
      if (mut.action === 'add') {
        const spXml = buildSliderParamsXml(mut.sliderParams);
        const intAttr = tag === 'filter' && mut.intensity !== undefined ? ` intensity="${escapeXmlAttrValue(formatNum(mut.intensity))}"` : '';
        const applyAttr = tag === 'effect' && mut.applyType ? ` apply_type="${escapeXmlAttrValue(mut.applyType)}"` : '';
        const timeXml = `<time start="${escapeXmlAttrValue(formatNum(mut.startMs))}" duration="${escapeXmlAttrValue(formatNum(mut.durationMs))}" />`;
        multiAdditions.push(`    <${tag} id="${escapeXmlAttrValue(mut.xmlId)}" ref="${escapeXmlAttrValue(mut.assetRef)}"${applyAttr}${intAttr}>${timeXml}${spXml}</${tag}>\n`);
      } else {
        const target = multiEl ? multiEl.children.find((c) => c.tag === tag && c.attrs?.id === mut.xmlId) : null;
        if (!target) throw fail('VISUAL_TARGET_NOT_FOUND', `Standalone <${tag} id="${mut.xmlId}"> not found in <multi>`);
        applyNodeUpdateOrRemove(xml, edits, target, mut, tag);
      }
    } else {
      throw fail('INVALID_OPERATIONS', `Invalid visual scope: ${String(mut.scope)}`);
    }
  }

  edits.sort((a, b) => b.start - a.start);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].end > edits[i - 1].start) throw fail('VISUAL_CONFLICT', 'Overlapping XML edit spans in visual mutations');
  }
  let updated = xml;
  for (const edit of edits) {
    updated = `${updated.slice(0, edit.start)}${edit.replacement}${updated.slice(edit.end)}`;
  }
  if (multiAdditions.length > 0) {
    const joined = multiAdditions.join('');
    if (/<\/multi>/.test(updated)) {
      updated = updated.replace(/<\/multi>/, `${joined}  </multi>`);
    } else if (/<multi\s*\/>/.test(updated)) {
      updated = updated.replace(/<multi\s*\/>/, `<multi>\n${joined}  </multi>`);
    } else {
      updated = updated.replace(/<\/draft>/, `<multi>\n${joined}  </multi></draft>`);
    }
  }
  return { xml: updated, appliedCount: mutations.length };
}

function applyNodeUpdateOrRemove(xml, edits, target, mut, tag) {
  if (mut.action === 'remove') {
    let delStart = target.start;
    let delEnd = target.end;
    const lineStart = xml.lastIndexOf('\n', target.start - 1);
    if (lineStart >= 0 && /^[ \t]*$/.test(xml.slice(lineStart + 1, target.start))) {
      const nlMatch = /^[ \t]*\r?\n/.exec(xml.slice(target.end));
      if (nlMatch) { delStart = lineStart + 1; delEnd = target.end + nlMatch[0].length; }
      else delStart = lineStart;
    }
    edits.push({ start: delStart, end: delEnd, replacement: '' });
    return;
  }

  // Update action
  const attrInserts = [];
  if (mut.assetRef !== undefined) {
    const s = target.attrSpans.ref;
    if (s) edits.push({ start: s.valueStart, end: s.valueEnd, replacement: escapeXmlAttrValue(mut.assetRef) });
    else attrInserts.push(`ref="${escapeXmlAttrValue(mut.assetRef)}"`);
  }
  if (tag === 'filter' && mut.intensity !== undefined) {
    const val = escapeXmlAttrValue(formatNum(mut.intensity));
    const s = target.attrSpans.intensity;
    if (s) edits.push({ start: s.valueStart, end: s.valueEnd, replacement: val });
    else attrInserts.push(`intensity="${val}"`);
  }
  if (tag === 'effect' && mut.applyType !== undefined) {
    const val = escapeXmlAttrValue(mut.applyType);
    const s = target.attrSpans.apply_type;
    if (s) edits.push({ start: s.valueStart, end: s.valueEnd, replacement: val });
    else attrInserts.push(`apply_type="${val}"`);
  }
  if (mut.startMs !== undefined || mut.durationMs !== undefined) {
    const timeEl = target.children.find((c) => c.tag === 'time');
    if (!timeEl) throw fail('VISUAL_XML_INVALID', `Standalone <${tag}> missing <time> element`);
    if (mut.startMs !== undefined && timeEl.attrSpans.start) {
      edits.push({ start: timeEl.attrSpans.start.valueStart, end: timeEl.attrSpans.start.valueEnd, replacement: escapeXmlAttrValue(formatNum(mut.startMs)) });
    }
    if (mut.durationMs !== undefined && timeEl.attrSpans.duration) {
      edits.push({ start: timeEl.attrSpans.duration.valueStart, end: timeEl.attrSpans.duration.valueEnd, replacement: escapeXmlAttrValue(formatNum(mut.durationMs)) });
    }
  }
  // Slider params update
  if (mut.sliderParams !== undefined && Object.keys(mut.sliderParams).length > 0) {
    const spEl = target.children.find((c) => c.tag === 'slider_params');
    if (spEl) {
      const spInserts = [];
      for (const [k, v] of Object.entries(mut.sliderParams)) {
        const val = escapeXmlAttrValue(formatNum(v));
        const s = spEl.attrSpans[k];
        if (s) edits.push({ start: s.valueStart, end: s.valueEnd, replacement: val });
        else spInserts.push(`${k}="${val}"`);
      }
      if (spInserts.length > 0) {
        const pos = spEl.selfClosing ? spEl.openTagEnd - 2 : spEl.openTagEnd - 1;
        edits.push({ start: pos, end: pos, replacement: `${xml[pos - 1] === ' ' ? '' : ' '}${spInserts.join(' ')}${spEl.selfClosing ? ' ' : ''}` });
      }
    } else if (target.selfClosing) {
      // Expand self-closing tag to hold <slider_params ... />
      const existingOpen = xml.slice(target.start, target.openTagEnd - 2).trimEnd();
      const extraAttrs = attrInserts.length ? ` ${attrInserts.join(' ')}` : '';
      edits.push({ start: target.start, end: target.end, replacement: `${existingOpen}${extraAttrs}>${buildSliderParamsXml(mut.sliderParams)}</${tag}>` });
      return;
    } else {
      const closeStart = xml.lastIndexOf(`</${tag}`, target.end);
      edits.push({ start: closeStart, end: closeStart, replacement: buildSliderParamsXml(mut.sliderParams) });
    }
  }
  if (attrInserts.length > 0) {
    const pos = target.selfClosing ? target.openTagEnd - 2 : target.openTagEnd - 1;
    edits.push({ start: pos, end: pos, replacement: `${xml[pos - 1] === ' ' ? '' : ' '}${attrInserts.join(' ')}${target.selfClosing ? ' ' : ''}` });
  }
}

export function diffDraftVisualEffects(beforeParsed, afterParsed) {
  const diffList = (bArr = [], aArr = [], keyFn) => {
    const bMap = new Map(bArr.map((x) => [keyFn(x), x]));
    const aMap = new Map(aArr.map((x) => [keyFn(x), x]));
    const added = [];
    const removed = [];
    const changed = [];
    for (const [k, b] of bMap.entries()) {
      const a = aMap.get(k);
      if (!a) removed.push({ key: k, before: b });
      else if (JSON.stringify(b) !== JSON.stringify(a)) changed.push({ key: k, before: b, after: a });
    }
    for (const [k, a] of aMap.entries()) {
      if (!bMap.has(k)) added.push({ key: k, after: a });
    }
    return { added, removed, changed, summary: { addedCount: added.length, removedCount: removed.length, changedCount: changed.length } };
  };
  const fKey = (x) => (x.scope === 'range' ? `range:${x.segId || x.xmlId}` : `clip:${x.hostSegId}:${x.instanceIndex}`);
  return {
    filters: diffList(beforeParsed?.filters, afterParsed?.filters, fKey),
    effects: diffList(beforeParsed?.effects, afterParsed?.effects, fKey),
  };
}
