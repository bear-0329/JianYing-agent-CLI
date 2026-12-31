// Pure XML parser, cutpoint builder, span-preserving mutator, and differ
// for native JianYing <transition> nodes. Zero I/O, fully offline-testable.

import { BlueprintKitError } from './errors.mjs';
import { escapeXmlAttrValue, parseXmlElementTree } from './draft-xml.mjs';
import { extractPlatformIdFromLyraResource } from './native-catalog.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

function parseFiniteNum(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Extract structured transition metadata from a segment's direct <transition> child.
 */
export function extractTransitionFromNode(node, { resourceByRef = new Map(), idByXmlId = new Map() } = {}) {
  const trNode = node.children?.find((c) => c.tag === 'transition') || null;
  if (!trNode) return null;
  const xmlId = trNode.attrs.id ?? null;
  const segId = xmlId ? (idByXmlId.get(xmlId) ?? null) : null;
  const assetRef = trNode.attrs.ref ?? null;
  const resource = assetRef ? (resourceByRef.get(assetRef) ?? null) : null;
  const rawResId = typeof resource?.resource_id === 'string' && resource.resource_id.trim()
    ? resource.resource_id.trim()
    : null;
  const lyraResource = typeof resource?.lyra_resource === 'string' ? resource.lyra_resource : null;
  const platformResourceId = rawResId || extractPlatformIdFromLyraResource(lyraResource);
  const durationMs = parseFiniteNum(trNode.attrs.duration);
  return {
    xmlId,
    segId,
    assetRef,
    platformResourceId,
    lyraResource,
    title: resource?.title ?? null,
    durationMs,
    durationUs: durationMs !== null ? Math.round(durationMs * 1000) : null,
    resourceType: resource?.type ?? 'transition',
  };
}

/**
 * Build deterministic cutpoints[] and transitions[] arrays from parsed segments.
 * - On <main>: consecutive segments with exact adjacency (endMs === next.startMs).
 * - On <multi>: ONLY when two segments share an explicit non-null trackRef AND exact adjacency.
 *   Never invents <multi> cutpoints from XML sibling order alone.
 */
export function buildCutpointsAndTransitions(segments = []) {
  const cutpoints = [];
  const transitions = [];

  const mainSegs = segments
    .filter((s) => s.container === 'main')
    .sort((a, b) => a.order - b.order);

  const leftCutpointByXmlId = new Map();

  for (let i = 0; i < mainSegs.length - 1; i++) {
    const left = mainSegs[i];
    const right = mainSegs[i + 1];
    const adjacent = left.endMs !== null && right.startMs !== null && left.endMs === right.startMs;
    const supported = adjacent && left.type === 'video' && right.type === 'video';
    let rejectionReason = null;
    if (!adjacent) rejectionReason = 'segments are not temporally adjacent';
    else if (left.type !== 'video' || right.type !== 'video') {
      rejectionReason = `transition between <${left.type}> and <${right.type}> is not verified supported`;
    }
    const tr = left.transition ? { ...left.transition } : null;
    const cutpointIndex = cutpoints.length;
    cutpoints.push({
      index: cutpointIndex,
      container: 'main',
      trackRef: left.trackRef ?? null,
      leftSegId: left.segId,
      leftXmlId: left.xmlId,
      leftType: left.type,
      leftStartMs: left.startMs,
      leftEndMs: left.endMs,
      leftDurationMs: left.durationMs,
      rightSegId: right.segId,
      rightXmlId: right.xmlId,
      rightType: right.type,
      rightStartMs: right.startMs,
      rightEndMs: right.endMs,
      rightDurationMs: right.durationMs,
      cutTimeMs: left.endMs,
      adjacent,
      supported,
      ...(rejectionReason ? { rejectionReason } : {}),
      hasTransition: Boolean(tr),
      transition: tr,
    });
    if (left.xmlId) leftCutpointByXmlId.set(left.xmlId, { cutpointIndex, left, right });
  }

  // Track-verified <multi> adjacency ONLY (never infer from XML sibling order).
  const multiByTrack = new Map();
  for (const seg of segments) {
    if (seg.container !== 'multi' || !seg.trackRef) continue;
    const list = multiByTrack.get(seg.trackRef) || [];
    list.push(seg);
    multiByTrack.set(seg.trackRef, list);
  }
  for (const [trackRef, list] of multiByTrack.entries()) {
    const sorted = [...list].sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
    for (let i = 0; i < sorted.length - 1; i++) {
      const left = sorted[i];
      const right = sorted[i + 1];
      if (left.endMs === null || right.startMs === null || left.endMs !== right.startMs) continue;
      const tr = left.transition ? { ...left.transition } : null;
      const cutpointIndex = cutpoints.length;
      cutpoints.push({
        index: cutpointIndex,
        container: 'multi',
        trackRef,
        leftSegId: left.segId,
        leftXmlId: left.xmlId,
        leftType: left.type,
        leftStartMs: left.startMs,
        leftEndMs: left.endMs,
        leftDurationMs: left.durationMs,
        rightSegId: right.segId,
        rightXmlId: right.xmlId,
        rightType: right.type,
        rightStartMs: right.startMs,
        rightEndMs: right.endMs,
        rightDurationMs: right.durationMs,
        cutTimeMs: left.endMs,
        adjacent: true,
        supported: false,
        rejectionReason: '<multi> transitions are not verified supported on this engine',
        hasTransition: Boolean(tr),
        transition: tr,
      });
      if (left.xmlId) leftCutpointByXmlId.set(left.xmlId, { cutpointIndex, left, right });
    }
  }

  for (const seg of segments) {
    if (!seg.transition) continue;
    const cpInfo = seg.xmlId ? leftCutpointByXmlId.get(seg.xmlId) : null;
    transitions.push({
      cutpointIndex: cpInfo ? cpInfo.cutpointIndex : null,
      container: seg.container,
      trackRef: seg.trackRef ?? null,
      leftSegId: seg.segId,
      leftXmlId: seg.xmlId,
      rightSegId: cpInfo ? cpInfo.right.segId : null,
      rightXmlId: cpInfo ? cpInfo.right.xmlId : null,
      cutTimeMs: seg.endMs,
      ...seg.transition,
    });
  }

  return { cutpoints, transitions };
}

/**
 * Format duration ms cleanly without trailing noise (keeps integers like 500 or decimals like 466.666).
 */
export function formatTransitionDurationMs(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw fail('INVALID_OPERATIONS', `transition durationMs must be a positive finite number (got ${durationMs})`);
  }
  return Number.isInteger(durationMs) ? String(durationMs) : String(Math.round(durationMs * 1000) / 1000);
}

/**
 * Apply one or more span-preserving <transition> mutations to blueprint XML.
 * Each mutation:
 *   { action: 'add', leftXmlId, transitionXmlId, assetRef, durationMs }
 *   { action: 'update', leftXmlId, assetRef?, durationMs? }
 *   { action: 'remove', leftXmlId }
 */
export function applyTransitionXmlMutations(xml, mutations) {
  if (typeof xml !== 'string' || !xml) throw fail('DRAFT_XML_INVALID', 'xml must be a non-empty string');
  if (!Array.isArray(mutations) || mutations.length === 0) return { xml, appliedCount: 0 };

  const doc = parseXmlElementTree(xml);
  const draftEl = doc.children.find((c) => c.tag === 'draft');
  if (!draftEl) throw fail('DRAFT_XML_INVALID', 'Missing <draft> root element');

  const nodeById = new Map();
  for (const container of draftEl.children) {
    if (container.tag !== 'main' && container.tag !== 'multi') continue;
    for (const child of container.children) {
      if (child.attrs?.id) {
        if (nodeById.has(child.attrs.id)) {
          throw fail('AMBIGUOUS_TRANSITION_TARGET', `Duplicate XML node id="${child.attrs.id}"`, { xmlId: child.attrs.id });
        }
        nodeById.set(child.attrs.id, child);
      }
    }
  }

  const edits = [];
  for (const mut of mutations) {
    const node = nodeById.get(mut.leftXmlId);
    if (!node) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `Left segment id="${mut.leftXmlId}" not found in blueprint XML`, { leftXmlId: mut.leftXmlId });
    }
    const existingTrNodes = node.children.filter((c) => c.tag === 'transition');
    if (existingTrNodes.length > 1) {
      throw fail('TRANSITION_XML_INVALID', `Segment id="${mut.leftXmlId}" has multiple (${existingTrNodes.length}) <transition> children`, { leftXmlId: mut.leftXmlId });
    }
    const existing = existingTrNodes[0] || null;

    if (mut.action === 'add') {
      if (existing) {
        throw fail('TRANSITION_ALREADY_EXISTS', `Segment id="${mut.leftXmlId}" already has a <transition> child`, { leftXmlId: mut.leftXmlId });
      }
      if (node.selfClosing) {
        throw fail('TRANSITION_XML_INVALID', `Cannot insert <transition> into self-closing <${node.tag} id="${mut.leftXmlId}"/>`, { leftXmlId: mut.leftXmlId });
      }
      if (!mut.transitionXmlId || !mut.assetRef) {
        throw fail('INVALID_OPERATIONS', 'add transition mutation requires transitionXmlId and assetRef');
      }
      const durStr = formatTransitionDurationMs(mut.durationMs);
      const closeStart = xml.lastIndexOf(`</${node.tag}`, node.end);
      if (closeStart < node.innerStart) {
        throw fail('DRAFT_XML_INVALID', `Cannot locate closing </${node.tag}> for id="${mut.leftXmlId}"`);
      }
      // Match sibling indentation cleanly if present.
      const beforeClose = xml.slice(node.innerStart, closeStart);
      const trailingWsMatch = /\n([ \t]*)$/.exec(beforeClose);
      const indent = trailingWsMatch ? `${trailingWsMatch[1]}  ` : '      ';
      const parentIndent = trailingWsMatch ? trailingWsMatch[1] : '    ';
      const insertText = trailingWsMatch
        ? `  <transition id="${escapeXmlAttrValue(mut.transitionXmlId)}" ref="${escapeXmlAttrValue(mut.assetRef)}" duration="${escapeXmlAttrValue(durStr)}" />\n${parentIndent}`
        : `\n${indent}<transition id="${escapeXmlAttrValue(mut.transitionXmlId)}" ref="${escapeXmlAttrValue(mut.assetRef)}" duration="${escapeXmlAttrValue(durStr)}" />\n${parentIndent}`;
      edits.push({ start: closeStart, end: closeStart, replacement: insertText });
    } else if (mut.action === 'update') {
      if (!existing) {
        throw fail('TRANSITION_NOT_FOUND', `Segment id="${mut.leftXmlId}" has no <transition> child to update`, { leftXmlId: mut.leftXmlId });
      }
      if (mut.assetRef !== undefined) {
        const refSpan = existing.attrSpans.ref;
        if (!refSpan) throw fail('TRANSITION_XML_INVALID', `<transition> on "${mut.leftXmlId}" is missing ref attribute`);
        edits.push({ start: refSpan.valueStart, end: refSpan.valueEnd, replacement: escapeXmlAttrValue(mut.assetRef) });
      }
      if (mut.durationMs !== undefined) {
        const durSpan = existing.attrSpans.duration;
        const durStr = formatTransitionDurationMs(mut.durationMs);
        if (!durSpan) {
          const insertPos = existing.selfClosing ? existing.openTagEnd - 2 : existing.openTagEnd - 1;
          edits.push({ start: insertPos, end: insertPos, replacement: ` duration="${escapeXmlAttrValue(durStr)}"` });
        } else {
          edits.push({ start: durSpan.valueStart, end: durSpan.valueEnd, replacement: escapeXmlAttrValue(durStr) });
        }
      }
    } else if (mut.action === 'remove') {
      if (!existing) {
        throw fail('TRANSITION_NOT_FOUND', `Segment id="${mut.leftXmlId}" has no <transition> child to remove`, { leftXmlId: mut.leftXmlId });
      }
      // Remove full standalone line when <transition> sits on its own indented line.
      let delStart = existing.start;
      let delEnd = existing.end;
      const lineStart = xml.lastIndexOf('\n', existing.start - 1);
      if (lineStart >= 0 && /^[ \t]*$/.test(xml.slice(lineStart + 1, existing.start))) {
        const after = xml.slice(existing.end);
        const nlMatch = /^[ \t]*\r?\n/.exec(after);
        if (nlMatch) {
          delStart = lineStart + 1;
          delEnd = existing.end + nlMatch[0].length;
        } else {
          delStart = lineStart;
        }
      }
      edits.push({ start: delStart, end: delEnd, replacement: '' });
    } else {
      throw fail('INVALID_OPERATIONS', `Unsupported transition XML mutation action: ${String(mut.action)}`);
    }
  }

  // Apply edits from end to start so character offsets remain exact.
  edits.sort((a, b) => b.start - a.start);
  // Check for overlapping edit spans defensively.
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].end > edits[i - 1].start) {
      throw fail('TRANSITION_CONFLICT', 'Overlapping XML edit spans while applying transition mutations');
    }
  }

  let updated = xml;
  for (const edit of edits) {
    updated = `${updated.slice(0, edit.start)}${edit.replacement}${updated.slice(edit.end)}`;
  }
  return { xml: updated, appliedCount: mutations.length };
}

/**
 * Diff transitions between two parsed blueprint snapshots.
 */
export function diffDraftTransitions(beforeParsed, afterParsed) {
  const keyOf = (t) => `${t.container}:${t.leftSegId || t.leftXmlId || 'unknown'}`;
  const bMap = new Map((beforeParsed?.transitions || []).map((t) => [keyOf(t), t]));
  const aMap = new Map((afterParsed?.transitions || []).map((t) => [keyOf(t), t]));
  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  for (const [k, b] of bMap.entries()) {
    const a = aMap.get(k);
    if (!a) {
      removed.push({ key: k, leftSegId: b.leftSegId, rightSegId: b.rightSegId, before: b });
      continue;
    }
    const diffs = {};
    for (const f of ['platformResourceId', 'durationMs', 'assetRef', 'title']) {
      if (b[f] !== a[f]) diffs[f] = { before: b[f], after: a[f] };
    }
    if (Object.keys(diffs).length > 0) {
      changed.push({ key: k, leftSegId: a.leftSegId, rightSegId: a.rightSegId, fields: diffs });
    } else {
      unchanged.push({ key: k, leftSegId: a.leftSegId, rightSegId: a.rightSegId });
    }
  }
  for (const [k, a] of aMap.entries()) {
    if (!bMap.has(k)) {
      added.push({ key: k, leftSegId: a.leftSegId, rightSegId: a.rightSegId, after: a });
    }
  }
  return {
    added,
    removed,
    changed,
    unchanged,
    summary: {
      beforeCount: bMap.size,
      afterCount: aMap.size,
      addedCount: added.length,
      removedCount: removed.length,
      changedCount: changed.length,
      unchangedCount: unchanged.length,
    },
  };
}
