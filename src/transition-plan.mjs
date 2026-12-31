// Shared pure planner for R4 native transition operations.
// Used identically by dry-run `preflightOperations` and real `applyBatch` execution.
// Zero I/O, zero resource binding mutations, zero side effects.

import { BlueprintKitError } from './errors.mjs';
import { validatePlatformResourceId } from './native-catalog.mjs';

export const TRANSITION_OPERATION_TYPES = new Set([
  'add_transition',
  'update_transition',
  'remove_transition',
]);

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

function findUniqueSegmentBySegId(segments, segId, role) {
  const hits = segments.filter((s) => s.segId === segId);
  if (hits.length === 0) {
    throw fail('TARGET_SEGMENT_NOT_FOUND', `Transition ${role} segment not found for segId "${segId}"`, { role, segId });
  }
  if (hits.length > 1) {
    throw fail('AMBIGUOUS_TRANSITION_TARGET', `Multiple segments share ${role} segId "${segId}"`, { role, segId, count: hits.length });
  }
  return hits[0];
}

function validateCutpointPair(parsed, leftSegId, rightSegId) {
  if (leftSegId === rightSegId) {
    throw fail('TRANSITION_INVALID_TARGET', 'leftSegId and rightSegId must refer to two distinct adjacent clips', { leftSegId, rightSegId });
  }
  const segments = parsed.segments || [];
  const left = findUniqueSegmentBySegId(segments, leftSegId, 'leftSegId');
  const right = findUniqueSegmentBySegId(segments, rightSegId, 'rightSegId');

  if (left.container !== right.container) {
    throw fail('TRANSITION_CROSS_TRACK', `Cannot place transition across containers (<${left.container}> -> <${right.container}>)`, {
      leftSegId, rightSegId, leftContainer: left.container, rightContainer: right.container,
    });
  }
  if (left.container === 'multi') {
    if (!left.trackRef || !right.trackRef || left.trackRef !== right.trackRef) {
      throw fail('TRANSITION_CROSS_TRACK', 'Cannot place transition on <multi> segments without verified matching trackRef', {
        leftSegId, rightSegId, leftTrackRef: left.trackRef ?? null, rightTrackRef: right.trackRef ?? null,
      });
    }
    throw fail('TRANSITION_UNSUPPORTED_TRACK', '<multi> transitions are not verified supported on JianYing 12.1', {
      leftSegId, rightSegId, trackRef: left.trackRef,
    });
  }

  // Main track checks
  const mainSegs = segments.filter((s) => s.container === 'main').sort((a, b) => a.order - b.order);
  const leftIdx = mainSegs.findIndex((s) => s.segId === leftSegId);
  const rightIdx = mainSegs.findIndex((s) => s.segId === rightSegId);

  if (leftIdx === mainSegs.length - 1) {
    throw fail('TRANSITION_LAST_SEGMENT', 'Cannot add or edit a transition on the last segment of <main>', { leftSegId, rightSegId });
  }
  if (rightIdx < leftIdx) {
    throw fail('TRANSITION_REVERSED_ORDER', 'leftSegId appears after rightSegId on <main>; check clip order', {
      leftSegId, rightSegId, leftOrder: left.order, rightOrder: right.order,
    });
  }
  if (rightIdx !== leftIdx + 1) {
    throw fail('TRANSITION_NOT_ADJACENT', 'leftSegId and rightSegId are not directly adjacent on <main> (intervening clip exists)', {
      leftSegId, rightSegId, leftOrder: left.order, rightOrder: right.order,
    });
  }
  if (left.endMs === null || right.startMs === null || left.endMs !== right.startMs) {
    throw fail('TRANSITION_NOT_ADJACENT', `Segments are not temporally adjacent (left.endMs=${left.endMs}, right.startMs=${right.startMs})`, {
      leftSegId, rightSegId, leftEndMs: left.endMs, rightStartMs: right.startMs,
    });
  }
  if (left.type !== 'video' || right.type !== 'video') {
    throw fail('TRANSITION_UNSUPPORTED_SEGMENT_TYPE', `Native transition requires <video> segments (got <${left.type}> -> <${right.type}>)`, {
      leftSegId, rightSegId, leftType: left.type, rightType: right.type,
    });
  }

  const cutpoint = (parsed.cutpoints || []).find(
    (cp) => cp.leftSegId === leftSegId && cp.rightSegId === rightSegId,
  ) || null;
  return { left, right, leftIdx, rightIdx, cutpoint };
}

function durationNearlyEqual(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return Math.abs(Number(a) - Number(b)) < 0.01;
}

/**
 * Validate and plan a sequence of transition operations against a parsed draft.
 * Checks:
 *   - stateHash freshness (when provided)
 *   - adjacency, order, container, track, non-last, segment type
 *   - duplicate/conflicting ops targeting the same cutpoint in one batch
 *   - optimistic expectedDurationMs / expectedPlatformResourceId
 *   - duration bounds (>0, <= left.durationMs, <= right.durationMs)
 *   - adjacent transition squeeze (prev->clip + clip->next <= clip.durationMs)
 *   - idempotent no-ops (0 apply / 0 write if whole batch is noop)
 *   - deduplicated requiredResources by (resourceType, platformResourceId)
 */
/**
 * R5-0.1: Enforce request-level expectedStateHash consistency.
 * - Rejects empty/non-string hashes (INVALID_OPERATIONS)
 * - Rejects conflicting distinct hashes within one batch (DRAFT_STATE_HASH_CONFLICT)
 * - When `required` is true, rejects missing hash (DRAFT_STATE_HASH_REQUIRED)
 * - When `parsedStateHash` is given, rejects stale/manifest hashes (DRAFT_STATE_STALE)
 */
export function resolveRequestExpectedStateHash(ops = [], {
  required = false,
  parsedStateHash = null,
  stage = 'preflight',
} = {}) {
  if (!Array.isArray(ops)) {
    throw fail('INVALID_OPERATIONS', 'operations must be an array');
  }
  const provided = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || typeof op !== 'object') continue;
    if (op.expectedStateHash === undefined) continue;
    if (typeof op.expectedStateHash !== 'string' || !op.expectedStateHash.trim()) {
      throw fail('INVALID_OPERATIONS', `operations[${i}].expectedStateHash must be a non-empty string`, { stage, opIndex: i });
    }
    provided.push(op.expectedStateHash.trim());
  }
  const uniqueHashes = [...new Set(provided)];
  if (uniqueHashes.length > 1) {
    throw fail('DRAFT_STATE_HASH_CONFLICT', `Conflicting expectedStateHash values in one batch (${uniqueHashes.join(', ')}); all operations in a request must share one draft version`, {
      stage,
      providedHashes: uniqueHashes,
    });
  }
  if (uniqueHashes.length === 0) {
    if (required) {
      throw fail('DRAFT_STATE_HASH_REQUIRED', 'expectedStateHash is required for existing-draft transition/visual edits; inspect the draft first and pass the returned canonical stateHash', {
        stage,
        ...(parsedStateHash ? { actualDraftInfoHash: parsedStateHash } : {}),
      });
    }
    return undefined;
  }
  const reqHash = uniqueHashes[0];
  if (parsedStateHash !== null) {
    if (!parsedStateHash) {
      throw fail('DRAFT_STATE_UNVERIFIABLE', 'Cannot verify expectedStateHash because canonical draft_info.json hash is unavailable', { stage });
    }
    if (reqHash !== parsedStateHash) {
      const looksLikeManifest = /^[0-9a-f]{32}$/i.test(reqHash) && /^[0-9a-f]{64}$/i.test(parsedStateHash);
      throw fail('DRAFT_STATE_STALE', looksLikeManifest
        ? `expectedStateHash "${reqHash}" looks like a selection manifest, not canonical draft_info.json SHA-256 (actual=${parsedStateHash})`
        : `Draft state changed since last read (expected ${reqHash}, actual draftInfoHash=${parsedStateHash})`, {
        stage,
        expectedStateHash: reqHash,
        actualDraftInfoHash: parsedStateHash,
      });
    }
  }
  return reqHash;
}

export function planTransitionOperations(parsed, ops = [], { requireStateHash = false } = {}) {
  if (!parsed || !Array.isArray(parsed.segments)) {
    throw fail('DRAFT_XML_INVALID', 'Parsed draft is required to plan transition operations');
  }
  if (!Array.isArray(ops)) {
    throw fail('INVALID_OPERATIONS', 'Transition operations must be an array');
  }
  const requestStateHash = resolveRequestExpectedStateHash(ops, {
    required: requireStateHash,
    parsedStateHash: parsed.state?.verifiable ? (parsed.state?.stateHash ?? null) : null,
    stage: 'preflight',
  });
  const missingStateHash = ops.length > 0 && requestStateHash === undefined;

  // Track simulated transition state per main-track leftSegId.
  const mainSegs = parsed.segments.filter((s) => s.container === 'main').sort((a, b) => a.order - b.order);
  const simByLeftSegId = new Map();
  for (const seg of mainSegs) {
    if (seg.transition) {
      simByLeftSegId.set(seg.segId, {
        platformResourceId: seg.transition.platformResourceId ?? null,
        durationMs: seg.transition.durationMs ?? null,
        assetRef: seg.transition.assetRef ?? null,
        xmlId: seg.transition.xmlId ?? null,
        title: seg.transition.title ?? null,
      });
    } else {
      simByLeftSegId.set(seg.segId, null);
    }
  }

  const seenCutpoints = new Set();
  const requiredMap = new Map();
  const steps = [];
  let hasMutatingOp = false;

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || typeof op !== 'object' || !TRANSITION_OPERATION_TYPES.has(op.type)) {
      throw fail('INVALID_OPERATIONS', `Invalid transition operation at index ${i}: ${String(op?.type)}`);
    }
    if (op.expectedStateHash !== undefined) {
      if (!parsed.state?.verifiable || !parsed.state?.stateHash) {
        throw fail('DRAFT_STATE_UNVERIFIABLE', 'Cannot verify expectedStateHash because canonical draft_info.json hash is unavailable', { stage: 'preflight' });
      }
      if (op.expectedStateHash !== parsed.state.stateHash) {
        throw fail('DRAFT_STATE_STALE', `Draft state changed since last read (expected ${op.expectedStateHash}, actual draftInfoHash=${parsed.state.stateHash})`, {
          stage: 'preflight',
          expectedStateHash: op.expectedStateHash,
          actualDraftInfoHash: parsed.state.stateHash,
        });
      }
    }

    const { left, right, leftIdx, cutpoint } = validateCutpointPair(parsed, op.leftSegId, op.rightSegId);
    const cpKey = `${op.leftSegId}->${op.rightSegId}`;
    if (seenCutpoints.has(cpKey)) {
      throw fail('TRANSITION_CONFLICT', `Multiple operations target the same cutpoint (${cpKey}) in one batch`, {
        leftSegId: op.leftSegId, rightSegId: op.rightSegId, opIndex: i,
      });
    }
    seenCutpoints.add(cpKey);

    const existing = simByLeftSegId.get(left.segId) || null;
    const resourceType = op.resourceType ?? 'transition';
    if (resourceType !== 'transition') {
      throw fail('INVALID_OPERATIONS', `Unsupported transition resourceType "${resourceType}" (expected "transition")`);
    }

    if (op.type === 'add_transition') {
      const platformResourceId = validatePlatformResourceId(op.platformResourceId, `operations[${i}].platformResourceId`);
      if (!Number.isInteger(op.durationMs) || op.durationMs <= 0) {
        throw fail('INVALID_OPERATIONS', `add_transition.durationMs must be a positive integer (got ${op.durationMs})`);
      }
      if (left.durationMs !== null && op.durationMs > left.durationMs) {
        throw fail('TRANSITION_DURATION_OUT_OF_RANGE', `Transition duration (${op.durationMs}ms) exceeds left clip duration (${left.durationMs}ms)`, {
          leftSegId: left.segId, durationMs: op.durationMs, leftDurationMs: left.durationMs,
        });
      }
      if (right.durationMs !== null && op.durationMs > right.durationMs) {
        throw fail('TRANSITION_DURATION_OUT_OF_RANGE', `Transition duration (${op.durationMs}ms) exceeds right clip duration (${right.durationMs}ms)`, {
          rightSegId: right.segId, durationMs: op.durationMs, rightDurationMs: right.durationMs,
        });
      }

      if (existing) {
        const sameRes = existing.platformResourceId === platformResourceId;
        const sameDur = durationNearlyEqual(existing.durationMs, op.durationMs);
        if (sameRes && sameDur) {
          steps.push({
            opIndex: i,
            type: op.type,
            action: 'add',
            noop: true,
            cutpointIndex: cutpoint?.index ?? leftIdx,
            leftSegId: left.segId,
            leftXmlId: left.xmlId,
            rightSegId: right.segId,
            rightXmlId: right.xmlId,
            platformResourceId,
            resourceType,
            keyword: op.keyword ?? null,
            requestedDurationMs: op.durationMs,
            previousDurationMs: existing.durationMs,
            previousPlatformResourceId: existing.platformResourceId,
          });
          continue;
        }
        throw fail('TRANSITION_ALREADY_EXISTS', `Cutpoint (${cpKey}) already has a transition (${existing.platformResourceId}, ${existing.durationMs}ms); use update_transition instead`, {
          leftSegId: left.segId, rightSegId: right.segId, existing,
        });
      }

      simByLeftSegId.set(left.segId, {
        platformResourceId,
        durationMs: op.durationMs,
        assetRef: null,
        xmlId: null,
        title: op.keyword ?? null,
      });
      const rk = `${resourceType}:${platformResourceId}`;
      if (!requiredMap.has(rk)) {
        requiredMap.set(rk, { type: resourceType, platformResourceId, keyword: op.keyword ?? '' });
      }
      hasMutatingOp = true;
      steps.push({
        opIndex: i,
        type: op.type,
        action: 'add',
        noop: false,
        cutpointIndex: cutpoint?.index ?? leftIdx,
        leftSegId: left.segId,
        leftXmlId: left.xmlId,
        rightSegId: right.segId,
        rightXmlId: right.xmlId,
        platformResourceId,
        resourceType,
        keyword: op.keyword ?? null,
        requestedDurationMs: op.durationMs,
      });
    } else if (op.type === 'update_transition') {
      if (!existing) {
        throw fail('TRANSITION_NOT_FOUND', `Cutpoint (${cpKey}) has no existing transition to update`, {
          leftSegId: left.segId, rightSegId: right.segId,
        });
      }
      if (op.durationMs === undefined && op.platformResourceId === undefined) {
        throw fail('INVALID_OPERATIONS', 'update_transition must specify at least one of durationMs or platformResourceId');
      }
      if (op.expectedDurationMs !== undefined && !durationNearlyEqual(existing.durationMs, op.expectedDurationMs)) {
        throw fail('TRANSITION_VALUE_MISMATCH', `Expected transition duration ${op.expectedDurationMs}ms on (${cpKey}), found ${existing.durationMs}ms`, {
          leftSegId: left.segId, rightSegId: right.segId, expectedDurationMs: op.expectedDurationMs, actualDurationMs: existing.durationMs,
        });
      }
      if (op.expectedPlatformResourceId !== undefined && existing.platformResourceId !== op.expectedPlatformResourceId) {
        throw fail('TRANSITION_VALUE_MISMATCH', `Expected transition platformResourceId "${op.expectedPlatformResourceId}" on (${cpKey}), found "${existing.platformResourceId}"`, {
          leftSegId: left.segId, rightSegId: right.segId, expectedPlatformResourceId: op.expectedPlatformResourceId, actualPlatformResourceId: existing.platformResourceId,
        });
      }
      const nextPlatformId = op.platformResourceId !== undefined
        ? validatePlatformResourceId(op.platformResourceId, `operations[${i}].platformResourceId`)
        : existing.platformResourceId;
      let nextDurationMs = existing.durationMs;
      if (op.durationMs !== undefined) {
        if (!Number.isInteger(op.durationMs) || op.durationMs <= 0) {
          throw fail('INVALID_OPERATIONS', `update_transition.durationMs must be a positive integer (got ${op.durationMs})`);
        }
        nextDurationMs = op.durationMs;
      }
      if (left.durationMs !== null && nextDurationMs > left.durationMs) {
        throw fail('TRANSITION_DURATION_OUT_OF_RANGE', `Transition duration (${nextDurationMs}ms) exceeds left clip duration (${left.durationMs}ms)`, {
          leftSegId: left.segId, durationMs: nextDurationMs, leftDurationMs: left.durationMs,
        });
      }
      if (right.durationMs !== null && nextDurationMs > right.durationMs) {
        throw fail('TRANSITION_DURATION_OUT_OF_RANGE', `Transition duration (${nextDurationMs}ms) exceeds right clip duration (${right.durationMs}ms)`, {
          rightSegId: right.segId, durationMs: nextDurationMs, rightDurationMs: right.durationMs,
        });
      }

      const sameRes = nextPlatformId === existing.platformResourceId;
      const sameDur = durationNearlyEqual(nextDurationMs, existing.durationMs);
      if (sameRes && sameDur) {
        steps.push({
          opIndex: i,
          type: op.type,
          action: 'update',
          noop: true,
          cutpointIndex: cutpoint?.index ?? leftIdx,
          leftSegId: left.segId,
          leftXmlId: left.xmlId,
          rightSegId: right.segId,
          rightXmlId: right.xmlId,
          platformResourceId: nextPlatformId,
          resourceType,
          keyword: op.keyword ?? null,
          requestedDurationMs: nextDurationMs,
          resourceChanged: false,
          previousDurationMs: existing.durationMs,
          previousPlatformResourceId: existing.platformResourceId,
        });
        continue;
      }

      const resourceChanged = !sameRes;
      if (resourceChanged) {
        const rk = `${resourceType}:${nextPlatformId}`;
        if (!requiredMap.has(rk)) {
          requiredMap.set(rk, { type: resourceType, platformResourceId: nextPlatformId, keyword: op.keyword ?? '' });
        }
      }
      simByLeftSegId.set(left.segId, {
        platformResourceId: nextPlatformId,
        durationMs: nextDurationMs,
        assetRef: resourceChanged ? null : existing.assetRef,
        xmlId: existing.xmlId,
        title: op.keyword ?? existing.title,
      });
      hasMutatingOp = true;
      steps.push({
        opIndex: i,
        type: op.type,
        action: 'update',
        noop: false,
        cutpointIndex: cutpoint?.index ?? leftIdx,
        leftSegId: left.segId,
        leftXmlId: left.xmlId,
        rightSegId: right.segId,
        rightXmlId: right.xmlId,
        platformResourceId: nextPlatformId,
        resourceType,
        keyword: op.keyword ?? null,
        requestedDurationMs: nextDurationMs,
        durationChanged: !sameDur,
        resourceChanged,
        previousDurationMs: existing.durationMs,
        previousPlatformResourceId: existing.platformResourceId,
      });
    } else if (op.type === 'remove_transition') {
      if (!existing) {
        throw fail('TRANSITION_NOT_FOUND', `Cutpoint (${cpKey}) has no existing transition to remove`, {
          leftSegId: left.segId, rightSegId: right.segId,
        });
      }
      if (op.expectedDurationMs !== undefined && !durationNearlyEqual(existing.durationMs, op.expectedDurationMs)) {
        throw fail('TRANSITION_VALUE_MISMATCH', `Expected transition duration ${op.expectedDurationMs}ms on (${cpKey}), found ${existing.durationMs}ms`, {
          leftSegId: left.segId, rightSegId: right.segId, expectedDurationMs: op.expectedDurationMs, actualDurationMs: existing.durationMs,
        });
      }
      if (op.expectedPlatformResourceId !== undefined && existing.platformResourceId !== op.expectedPlatformResourceId) {
        throw fail('TRANSITION_VALUE_MISMATCH', `Expected transition platformResourceId "${op.expectedPlatformResourceId}" on (${cpKey}), found "${existing.platformResourceId}"`, {
          leftSegId: left.segId, rightSegId: right.segId, expectedPlatformResourceId: op.expectedPlatformResourceId, actualPlatformResourceId: existing.platformResourceId,
        });
      }
      simByLeftSegId.set(left.segId, null);
      hasMutatingOp = true;
      steps.push({
        opIndex: i,
        type: op.type,
        action: 'remove',
        noop: false,
        cutpointIndex: cutpoint?.index ?? leftIdx,
        leftSegId: left.segId,
        leftXmlId: left.xmlId,
        rightSegId: right.segId,
        rightXmlId: right.xmlId,
        previousDurationMs: existing.durationMs,
        previousPlatformResourceId: existing.platformResourceId,
      });
    }
  }

  // Validate adjacent transition squeeze on simulated final main-track state:
  // a clip sitting between two transitions must be long enough to accommodate both.
  for (let i = 1; i < mainSegs.length - 1; i++) {
    const prev = mainSegs[i - 1];
    const curr = mainSegs[i];
    const leftTr = simByLeftSegId.get(prev.segId);
    const rightTr = simByLeftSegId.get(curr.segId);
    if (leftTr && rightTr && curr.durationMs !== null) {
      const combined = Number(leftTr.durationMs) + Number(rightTr.durationMs);
      if (combined > curr.durationMs) {
        throw fail('TRANSITION_DURATION_SQUEEZE', `Adjacent transitions on clip "${curr.segId}" sum to ${combined}ms, exceeding clip duration (${curr.durationMs}ms)`, {
          clipSegId: curr.segId,
          clipDurationMs: curr.durationMs,
          leftTransitionMs: leftTr.durationMs,
          rightTransitionMs: rightTr.durationMs,
          combinedMs: combined,
        });
      }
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
      addCount: steps.filter((s) => s.action === 'add' && !s.noop).length,
      updateCount: steps.filter((s) => s.action === 'update' && !s.noop).length,
      removeCount: steps.filter((s) => s.action === 'remove' && !s.noop).length,
      requiredResourceBindings: requiredResources.length,
    },
  };
}
