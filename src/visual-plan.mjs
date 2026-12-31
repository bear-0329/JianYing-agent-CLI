// Shared pure planner for all 9 R5 visual operations:
//   set_adjustments, reset_adjustments, copy_adjustments,
//   add_filter, update_filter, remove_filter,
//   add_effect, update_effect, remove_effect.
// Zero I/O, zero resource binding side effects.

import { BlueprintKitError } from './errors.mjs';
import { validatePlatformResourceId } from './native-catalog.mjs';
import { validateAdjustPatch, validateAdjustFieldList } from './color-adjustment.mjs';
import { resolveRequestExpectedStateHash } from './transition-plan.mjs';

export const VISUAL_OPERATION_TYPES = new Set([
  'set_adjustments',
  'reset_adjustments',
  'copy_adjustments',
  'add_filter',
  'update_filter',
  'remove_filter',
  'add_effect',
  'update_effect',
  'remove_effect',
]);

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

function findUniqueHost(segments, segId, role = 'segId') {
  if (typeof segId !== 'string' || !segId.trim()) {
    throw fail('INVALID_OPERATIONS', `${role} must be a non-empty string`);
  }
  const hits = segments.filter((s) => s.segId === segId.trim());
  if (hits.length === 0) throw fail('TARGET_SEGMENT_NOT_FOUND', `Segment not found for ${role} "${segId}"`, { role, segId });
  if (hits.length > 1) throw fail('AMBIGUOUS_VISUAL_TARGET', `Multiple segments share ${role} "${segId}"`, { role, segId });
  const seg = hits[0];
  if (seg.type === 'adjustment') {
    throw fail('READONLY_ADJUSTMENT', `Segment "${segId}" is a read-only <adjustment> layer`, { role, segId });
  }
  if (seg.type !== 'video' && seg.type !== 'image') {
    throw fail('UNSUPPORTED_VISUAL_TARGET', `Segment "${segId}" is <${seg.type}>; expected <video> or <image>`, { role, segId, type: seg.type });
  }
  if (seg.adjust && seg.adjust.editable === false) {
    throw fail('UNSUPPORTED_VISUAL_TARGET', `Segment "${segId}" <adjust> is not editable: ${seg.adjust.editRejectionReason || 'unknown'}`, { role, segId });
  }
  return seg;
}

function validateUniqueSegIds(arr, label = 'segIds') {
  if (!Array.isArray(arr) || arr.length === 0) {
    throw fail('INVALID_OPERATIONS', `${label} must be a non-empty array of segId strings`);
  }
  const seen = new Set();
  return arr.map((id, i) => {
    if (typeof id !== 'string' || !id.trim()) throw fail('INVALID_OPERATIONS', `${label}[${i}] must be a non-empty string`);
    const clean = id.trim();
    if (seen.has(clean)) throw fail('INVALID_OPERATIONS', `${label} contains duplicate segId "${clean}"`);
    seen.add(clean);
    return clean;
  });
}

function findUniqueInstance(list, { scope, hostSegId, segId, expectedPlatformResourceId, label }) {
  let matches;
  if (scope === 'range') {
    matches = (list || []).filter((x) => x.scope === 'range' && x.segId === segId);
  } else {
    matches = (list || []).filter((x) => x.scope === 'clip' && x.hostSegId === hostSegId);
    if (expectedPlatformResourceId) {
      matches = matches.filter((x) => x.platformResourceId === expectedPlatformResourceId);
    }
  }
  if (matches.length === 0) {
    throw fail('VISUAL_TARGET_NOT_FOUND', `No matching ${label} found`, { scope, hostSegId, segId, expectedPlatformResourceId });
  }
  if (matches.length > 1) {
    throw fail('AMBIGUOUS_VISUAL_TARGET', `Multiple (${matches.length}) ${label} instances matched; provide expectedPlatformResourceId or specific instance target`, {
      scope, hostSegId, segId, count: matches.length,
    });
  }
  const inst = matches[0];
  if (inst.editable === false) {
    throw fail('UNSUPPORTED_VISUAL_TARGET', `${label} instance is not editable: ${inst.editRejectionReason || 'unknown'}`);
  }
  return inst;
}

/**
 * Validate and plan a sequence of R5 visual operations against a parsed draft.
 * Returns { valid, dryRun, executable, missingStateHash, noop, requiredResources, steps, summary }.
 */
export function planVisualOperations(parsed, ops = [], { requireStateHash = false } = {}) {
  if (!parsed || !Array.isArray(parsed.segments)) {
    throw fail('DRAFT_XML_INVALID', 'Parsed draft is required to plan visual operations');
  }
  if (!Array.isArray(ops)) throw fail('INVALID_OPERATIONS', 'Visual operations must be an array');

  const requestStateHash = resolveRequestExpectedStateHash(ops, {
    required: requireStateHash,
    parsedStateHash: parsed.state?.verifiable ? (parsed.state?.stateHash ?? null) : null,
    stage: 'preflight',
  });
  const missingStateHash = ops.length > 0 && requestStateHash === undefined;

  const segments = parsed.segments;
  const requiredMap = new Map();
  const seenAdjustFields = new Map(); // hostSegId -> Set<field>
  const seenFilterTargets = new Set();
  const seenEffectTargets = new Set();
  const steps = [];
  let hasMutatingOp = false;

  const addRequired = (type, platformResourceId, keyword = '') => {
    const k = `${type}:${platformResourceId}`;
    if (!requiredMap.has(k)) requiredMap.set(k, { type, platformResourceId, keyword });
  };

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || typeof op !== 'object' || !VISUAL_OPERATION_TYPES.has(op.type)) {
      throw fail('INVALID_OPERATIONS', `Invalid visual operation at index ${i}: ${String(op?.type)}`);
    }

    if (op.type === 'set_adjustments') {
      const segIds = validateUniqueSegIds(op.segIds, `operations[${i}].segIds`);
      const patch = validateAdjustPatch(op.patch, { label: `operations[${i}].patch` });
      const targets = [];
      let opMutates = false;
      for (const sid of segIds) {
        const seg = findUniqueHost(segments, sid);
        const fSet = seenAdjustFields.get(sid) || new Set();
        const curExplicit = seg.adjust?.explicit || {};
        const effectivePatch = {};
        for (const [k, v] of Object.entries(patch)) {
          if (fSet.has(k)) {
            throw fail('VISUAL_CONFLICT', `Multiple operations modify adjust field "${k}" on segment "${sid}" in one batch`);
          }
          fSet.add(k);
          if (curExplicit[k] !== v) effectivePatch[k] = v;
        }
        seenAdjustFields.set(sid, fSet);
        const noop = Object.keys(effectivePatch).length === 0;
        if (!noop) opMutates = true;
        targets.push({ segId: sid, xmlId: seg.xmlId, patch: effectivePatch, requestedPatch: patch, noop, before: { ...curExplicit } });
      }
      if (opMutates) hasMutatingOp = true;
      steps.push({ opIndex: i, type: op.type, noop: !opMutates, targets });
    } else if (op.type === 'reset_adjustments') {
      const segIds = validateUniqueSegIds(op.segIds, `operations[${i}].segIds`);
      const fields = validateAdjustFieldList(op.fields, { label: `operations[${i}].fields` });
      const targets = [];
      let opMutates = false;
      for (const sid of segIds) {
        const seg = findUniqueHost(segments, sid);
        const fSet = seenAdjustFields.get(sid) || new Set();
        const curExplicit = seg.adjust?.explicit || {};
        const effectivePatch = {};
        for (const k of fields) {
          if (fSet.has(k)) throw fail('VISUAL_CONFLICT', `Multiple operations modify adjust field "${k}" on segment "${sid}" in one batch`);
          fSet.add(k);
          if (curExplicit[k] !== undefined && curExplicit[k] !== 0) effectivePatch[k] = 0;
        }
        seenAdjustFields.set(sid, fSet);
        const noop = Object.keys(effectivePatch).length === 0;
        if (!noop) opMutates = true;
        targets.push({ segId: sid, xmlId: seg.xmlId, fields, patch: effectivePatch, noop, before: { ...curExplicit } });
      }
      if (opMutates) hasMutatingOp = true;
      steps.push({ opIndex: i, type: op.type, noop: !opMutates, targets });
    } else if (op.type === 'copy_adjustments') {
      const source = findUniqueHost(segments, op.sourceSegId, 'sourceSegId');
      const targetSegIds = validateUniqueSegIds(op.targetSegIds, `operations[${i}].targetSegIds`);
      const fields = validateAdjustFieldList(op.fields, { label: `operations[${i}].fields` });
      const missingPolicy = op.missingFieldPolicy ?? 'preserve';
      if (!['preserve', 'reset'].includes(missingPolicy)) {
        throw fail('INVALID_OPERATIONS', `copy_adjustments.missingFieldPolicy must be "preserve" or "reset"`);
      }
      const srcExplicit = source.adjust?.explicit || {};
      const copiedPatch = {};
      for (const k of fields) {
        if (srcExplicit[k] !== undefined) copiedPatch[k] = srcExplicit[k];
        else if (missingPolicy === 'reset') copiedPatch[k] = 0;
      }
      const targets = [];
      let opMutates = false;
      for (const tid of targetSegIds) {
        if (tid === op.sourceSegId) throw fail('INVALID_OPERATIONS', 'copy_adjustments targetSegIds cannot include sourceSegId');
        const tgt = findUniqueHost(segments, tid, 'targetSegIds');
        const fSet = seenAdjustFields.get(tid) || new Set();
        const curExplicit = tgt.adjust?.explicit || {};
        const effectivePatch = {};
        for (const [k, v] of Object.entries(copiedPatch)) {
          if (fSet.has(k)) throw fail('VISUAL_CONFLICT', `Multiple operations modify adjust field "${k}" on segment "${tid}" in one batch`);
          fSet.add(k);
          if (curExplicit[k] !== v) effectivePatch[k] = v;
        }
        seenAdjustFields.set(tid, fSet);
        const noop = Object.keys(effectivePatch).length === 0;
        if (!noop) opMutates = true;
        targets.push({ segId: tid, xmlId: tgt.xmlId, patch: effectivePatch, requestedPatch: copiedPatch, noop, before: { ...curExplicit } });
      }
      if (opMutates) hasMutatingOp = true;
      steps.push({ opIndex: i, type: op.type, noop: !opMutates, sourceSegId: op.sourceSegId, fields, missingFieldPolicy: missingPolicy, targets });
    } else if (op.type === 'add_filter') {
      const scope = op.scope ?? 'clip';
      if (!['clip', 'range'].includes(scope)) throw fail('INVALID_OPERATIONS', `add_filter.scope must be "clip" or "range"`);
      const platformResourceId = validatePlatformResourceId(op.platformResourceId, `operations[${i}].platformResourceId`);
      const intensity = op.intensity ?? 100;
      if (typeof intensity !== 'number' || !Number.isFinite(intensity) || intensity < 0 || intensity > 100) {
        throw fail('INVALID_OPERATIONS', `add_filter.intensity must be a number in [0, 100]`);
      }
      if (scope === 'clip') {
        const host = findUniqueHost(segments, op.hostSegId, 'hostSegId');
        const tk = `filter:clip:${host.segId}`;
        if (seenFilterTargets.has(tk)) throw fail('VISUAL_CONFLICT', `Multiple filter operations target clip "${host.segId}" in one batch`);
        seenFilterTargets.add(tk);
        const existing = (parsed.filters || []).find((f) => f.scope === 'clip' && f.hostSegId === host.segId);
        if (existing) {
          throw fail('FILTER_ALREADY_EXISTS', `Clip "${host.segId}" already has a <filter> (${existing.platformResourceId}); use update_filter or remove_filter`, { hostSegId: host.segId, existing });
        }
        addRequired('filter', platformResourceId, op.keyword || '');
        hasMutatingOp = true;
        steps.push({ opIndex: i, type: op.type, kind: 'filter', scope, action: 'add', noop: false, hostSegId: host.segId, hostXmlId: host.xmlId, platformResourceId, keyword: op.keyword || '', intensity });
      } else {
        if (!Number.isInteger(op.startMs) || op.startMs < 0) throw fail('INVALID_OPERATIONS', 'add_filter (range) requires integer startMs >= 0');
        if (!Number.isInteger(op.durationMs) || op.durationMs <= 0) throw fail('INVALID_OPERATIONS', 'add_filter (range) requires integer durationMs > 0');
        addRequired('filter', platformResourceId, op.keyword || '');
        hasMutatingOp = true;
        steps.push({ opIndex: i, type: op.type, kind: 'filter', scope, action: 'add', noop: false, startMs: op.startMs, durationMs: op.durationMs, platformResourceId, keyword: op.keyword || '', intensity });
      }
    } else if (op.type === 'update_filter') {
      const scope = op.scope ?? (op.segId ? 'range' : 'clip');
      if (!['clip', 'range'].includes(scope)) throw fail('INVALID_OPERATIONS', `update_filter.scope must be "clip" or "range"`);
      const inst = findUniqueInstance(parsed.filters, {
        scope, hostSegId: op.hostSegId, segId: op.segId,
        expectedPlatformResourceId: op.expectedPlatformResourceId, label: 'filter',
      });
      const tk = scope === 'clip' ? `filter:clip:${inst.hostSegId}` : `filter:range:${inst.segId}`;
      if (seenFilterTargets.has(tk)) throw fail('VISUAL_CONFLICT', `Multiple filter operations target "${tk}" in one batch`);
      seenFilterTargets.add(tk);
      if (op.intensity !== undefined && (typeof op.intensity !== 'number' || !Number.isFinite(op.intensity) || op.intensity < 0 || op.intensity > 100)) {
        throw fail('INVALID_OPERATIONS', 'update_filter.intensity must be a number in [0, 100]');
      }
      const nextPlatformId = op.platformResourceId !== undefined
        ? validatePlatformResourceId(op.platformResourceId, `operations[${i}].platformResourceId`)
        : inst.platformResourceId;
      const resourceChanged = op.platformResourceId !== undefined && nextPlatformId !== inst.platformResourceId;
      if (resourceChanged) addRequired('filter', nextPlatformId, op.keyword || '');
      const nextIntensity = op.intensity ?? inst.intensity;
      const nextStartMs = op.startMs ?? inst.startMs;
      const nextDurationMs = op.durationMs ?? inst.durationMs;
      const noop = !resourceChanged && nextIntensity === inst.intensity && nextStartMs === inst.startMs && nextDurationMs === inst.durationMs;
      if (!noop) hasMutatingOp = true;
      steps.push({
        opIndex: i, type: op.type, kind: 'filter', scope, action: 'update', noop,
        hostSegId: inst.hostSegId ?? null, hostXmlId: inst.hostXmlId ?? null,
        segId: inst.segId ?? null, xmlId: inst.xmlId ?? null, instanceIndex: inst.instanceIndex ?? 0,
        platformResourceId: nextPlatformId, resourceChanged, keyword: op.keyword || '',
        intensity: nextIntensity, previousIntensity: inst.intensity,
        previousPlatformResourceId: inst.platformResourceId,
        ...(scope === 'range' ? { startMs: nextStartMs, durationMs: nextDurationMs } : {}),
      });
    } else if (op.type === 'remove_filter') {
      const scope = op.scope ?? (op.segId ? 'range' : 'clip');
      if (!['clip', 'range'].includes(scope)) throw fail('INVALID_OPERATIONS', `remove_filter.scope must be "clip" or "range"`);
      const inst = findUniqueInstance(parsed.filters, {
        scope, hostSegId: op.hostSegId, segId: op.segId,
        expectedPlatformResourceId: op.expectedPlatformResourceId, label: 'filter',
      });
      const tk = scope === 'clip' ? `filter:clip:${inst.hostSegId}` : `filter:range:${inst.segId}`;
      if (seenFilterTargets.has(tk)) throw fail('VISUAL_CONFLICT', `Multiple filter operations target "${tk}" in one batch`);
      seenFilterTargets.add(tk);
      hasMutatingOp = true;
      steps.push({
        opIndex: i, type: op.type, kind: 'filter', scope, action: 'remove', noop: false,
        hostSegId: inst.hostSegId ?? null, hostXmlId: inst.hostXmlId ?? null,
        segId: inst.segId ?? null, xmlId: inst.xmlId ?? null, instanceIndex: inst.instanceIndex ?? 0,
        previousPlatformResourceId: inst.platformResourceId, previousIntensity: inst.intensity,
      });
    } else if (op.type === 'add_effect') {
      if (op.intensity !== undefined) {
        throw fail('UNSUPPORTED_EFFECT_INTENSITY', 'Effects do NOT accept generic "intensity"; provide resource-declared sliderParams only');
      }
      const scope = op.scope ?? 'range';
      if (!['clip', 'range'].includes(scope)) throw fail('INVALID_OPERATIONS', `add_effect.scope must be "clip" or "range"`);
      const platformResourceId = validatePlatformResourceId(op.platformResourceId, `operations[${i}].platformResourceId`);
      if (scope === 'clip') {
        const host = findUniqueHost(segments, op.hostSegId, 'hostSegId');
        const hasTime = op.startMs !== undefined || op.durationMs !== undefined;
        if (hasTime) {
          if (!Number.isInteger(op.startMs) || op.startMs < 0) throw fail('INVALID_OPERATIONS', 'add_effect (clip) startMs must be an integer >= 0 when provided');
          if (!Number.isInteger(op.durationMs) || op.durationMs <= 0) throw fail('INVALID_OPERATIONS', 'add_effect (clip) durationMs must be an integer > 0 when provided');
        }
        addRequired('effect', platformResourceId, op.keyword || '');
        hasMutatingOp = true;
        steps.push({
          opIndex: i, type: op.type, kind: 'effect', scope, action: 'add', noop: false,
          hostSegId: host.segId, hostXmlId: host.xmlId, platformResourceId, keyword: op.keyword || '',
          sliderParams: op.sliderParams || {},
          ...(hasTime ? { startMs: op.startMs, durationMs: op.durationMs } : {}),
        });
      } else {
        if (!Number.isInteger(op.startMs) || op.startMs < 0) throw fail('INVALID_OPERATIONS', 'add_effect (range) requires integer startMs >= 0');
        if (!Number.isInteger(op.durationMs) || op.durationMs <= 0) throw fail('INVALID_OPERATIONS', 'add_effect (range) requires integer durationMs > 0');
        if (op.applyType === 'main') {
          throw fail('UNSUPPORTED_EFFECT_SCOPE_ISOLATION', 'JianYing 12.1 rewrites standalone <multi><effect apply_type="main"> to "global" and blurs overlay badges/titles. Pass applyType:"global" explicitly if global blur is intended, or use scope:"clip" <video><effect> per host clip to keep overlays crisp.', {
            scope: 'range', requestedApplyType: 'main', platformResourceId,
          });
        }
        const applyType = op.applyType ?? 'global';
        if (applyType !== 'global') throw fail('INVALID_OPERATIONS', 'add_effect.applyType must be "global" (or use scope:"clip" to isolate overlays)');
        addRequired('effect', platformResourceId, op.keyword || '');
        hasMutatingOp = true;
        steps.push({
          opIndex: i, type: op.type, kind: 'effect', scope, action: 'add', noop: false,
          startMs: op.startMs, durationMs: op.durationMs, applyType,
          ...(op.applyType === undefined ? { scopeWarning: 'applyType omitted on range effect; defaulting to "global" which affects overlays' } : {}),
          platformResourceId, keyword: op.keyword || '', sliderParams: op.sliderParams || {},
        });
      }
    } else if (op.type === 'update_effect') {
      if (op.intensity !== undefined) {
        throw fail('UNSUPPORTED_EFFECT_INTENSITY', 'Effects do NOT accept generic "intensity"; provide resource-declared sliderParams only');
      }
      const scope = op.scope ?? (op.segId ? 'range' : 'clip');
      if (!['clip', 'range'].includes(scope)) throw fail('INVALID_OPERATIONS', `update_effect.scope must be "clip" or "range"`);
      const inst = findUniqueInstance(parsed.effects, {
        scope, hostSegId: op.hostSegId, segId: op.segId,
        expectedPlatformResourceId: op.expectedPlatformResourceId, label: 'effect',
      });
      const tk = scope === 'clip' ? `effect:clip:${inst.hostSegId}:${inst.instanceIndex}` : `effect:range:${inst.segId}`;
      if (seenEffectTargets.has(tk)) throw fail('VISUAL_CONFLICT', `Multiple effect operations target "${tk}" in one batch`);
      seenEffectTargets.add(tk);
      const nextPlatformId = op.platformResourceId !== undefined
        ? validatePlatformResourceId(op.platformResourceId, `operations[${i}].platformResourceId`)
        : inst.platformResourceId;
      const resourceChanged = op.platformResourceId !== undefined && nextPlatformId !== inst.platformResourceId;
      if (resourceChanged || (op.sliderParams && Object.keys(op.sliderParams).length > 0)) {
        addRequired('effect', nextPlatformId, op.keyword || '');
      }
      if (scope === 'range' && op.applyType === 'main') {
        throw fail('UNSUPPORTED_EFFECT_SCOPE_ISOLATION', 'JianYing 12.1 rewrites standalone <multi><effect apply_type="main"> to "global" and blurs overlay badges/titles. Pass applyType:"global" explicitly or use scope:"clip".', {
          scope: 'range', requestedApplyType: 'main', segId: inst.segId,
        });
      }
      const nextStartMs = op.startMs ?? inst.startMs;
      const nextDurationMs = op.durationMs ?? inst.durationMs;
      const nextApplyType = op.applyType ?? inst.applyType;
      hasMutatingOp = true;
      steps.push({
        opIndex: i, type: op.type, kind: 'effect', scope, action: 'update', noop: false,
        hostSegId: inst.hostSegId ?? null, hostXmlId: inst.hostXmlId ?? null,
        segId: inst.segId ?? null, xmlId: inst.xmlId ?? null, instanceIndex: inst.instanceIndex ?? 0,
        platformResourceId: nextPlatformId, resourceChanged, keyword: op.keyword || '',
        sliderParams: op.sliderParams || {},
        ...(scope === 'range' ? { startMs: nextStartMs, durationMs: nextDurationMs, applyType: nextApplyType } : {}),
      });
    } else if (op.type === 'remove_effect') {
      const scope = op.scope ?? (op.segId ? 'range' : 'clip');
      if (!['clip', 'range'].includes(scope)) throw fail('INVALID_OPERATIONS', `remove_effect.scope must be "clip" or "range"`);
      const inst = findUniqueInstance(parsed.effects, {
        scope, hostSegId: op.hostSegId, segId: op.segId,
        expectedPlatformResourceId: op.expectedPlatformResourceId, label: 'effect',
      });
      const tk = scope === 'clip' ? `effect:clip:${inst.hostSegId}:${inst.instanceIndex}` : `effect:range:${inst.segId}`;
      if (seenEffectTargets.has(tk)) throw fail('VISUAL_CONFLICT', `Multiple effect operations target "${tk}" in one batch`);
      seenEffectTargets.add(tk);
      hasMutatingOp = true;
      steps.push({
        opIndex: i, type: op.type, kind: 'effect', scope, action: 'remove', noop: false,
        hostSegId: inst.hostSegId ?? null, hostXmlId: inst.hostXmlId ?? null,
        segId: inst.segId ?? null, xmlId: inst.xmlId ?? null, instanceIndex: inst.instanceIndex ?? 0,
        previousPlatformResourceId: inst.platformResourceId,
      });
    }
  }

  const requiredResources = Array.from(requiredMap.values());
  return {
    valid: true,
    dryRun: true,
    executable: !missingStateHash,
    missingStateHash,
    ...(missingStateHash ? { blockedReason: 'expectedStateHash is required for commit' } : {}),
    stateHash: parsed.state?.stateHash ?? null,
    expectedStateHash: requestStateHash ?? null,
    noop: !hasMutatingOp,
    requiredResources,
    steps,
    summary: {
      totalOps: ops.length,
      mutatingOps: steps.filter((s) => !s.noop).length,
      noopOps: steps.filter((s) => s.noop).length,
      requiredResourceBindings: requiredResources.length,
    },
  };
}
