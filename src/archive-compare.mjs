// Pure R6-D/F semantic archive & draft comparator.
// Compares Archive V1 vs V2 OR Source rebuild-spec/inspection vs Restored inspection.
// Matches segments by explicit map OR deterministic composite semantics (never bare ID equality).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BlueprintKitError } from './errors.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

function loadSide(input) {
  if (typeof input === 'string') {
    const specPath = join(input, 'project', 'rebuild-spec.json');
    const manPath = join(input, 'manifest.json');
    if (!existsSync(specPath) || !existsSync(manPath)) {
      throw fail('ARCHIVE_NOT_FOUND', `Expected archive with manifest.json and project/rebuild-spec.json at ${input}`);
    }
    const manifest = JSON.parse(readFileSync(manPath, 'utf8'));
    const spec = JSON.parse(readFileSync(specPath, 'utf8'));
    return {
      kind: 'archive',
      label: manifest.archiveId || input,
      archiveId: manifest.archiveId,
      projectId: manifest.sourceProvenance?.projectId ?? null,
      canvas: spec.canvas,
      timebase: spec.timebase,
      timing: spec.timing,
      segments: spec.segments || [],
      standaloneFilters: spec.standaloneFilters || [],
      standaloneEffects: spec.standaloneEffects || [],
      mediaCount: (manifest.media || []).length,
      platformDependencies: manifest.platformDependencies || [],
      unsupportedItems: manifest.unsupportedItems || [],
    };
  }
  if (input && typeof input === 'object' && Array.isArray(input.segments)) {
    return {
      kind: 'inspection',
      label: input.projectId || input.draftDir || 'inspection',
      archiveId: null,
      projectId: input.projectId ?? null,
      canvas: input.canvas,
      timebase: input.timebase,
      timing: input.timing,
      segments: input.segments.map((s) => ({
        sourceSegId: s.segId ?? s.sourceSegId ?? null,
        type: s.type,
        container: s.container,
        order: s.order,
        startMs: s.startMs,
        durationMs: s.durationMs,
        materialStartMs: s.materialStartMs ?? 0,
        speed: s.speed ?? 1,
        volume: s.volume ?? null,
        fade: s.fade ?? null,
        keyframes: s.keyframes || [],
        text: s.text ?? null,
        adjust: s.adjust ? { present: s.adjust.present, explicit: s.adjust.explicit || {}, hsl: s.adjust.hsl || [] } : null,
        transition: s.transition ? { platformResourceId: s.transition.platformResourceId ?? null, durationMs: s.transition.durationMs ?? null } : null,
        localFilters: s.localFilters || [],
        localEffects: s.localEffects || [],
      })),
      standaloneFilters: (input.filters || []).filter((f) => f.scope === 'range'),
      standaloneEffects: (input.effects || []).filter((e) => e.scope === 'range'),
      mediaCount: null,
      platformDependencies: [],
      unsupportedItems: [],
    };
  }
  throw fail('INVALID_OPTIONS', 'compareArchive inputs must be archive directory paths or parsed draft objects');
}

function normAdj(adj) {
  const out = {};
  for (const [k, v] of Object.entries(adj?.explicit || {})) {
    if (v !== 0 && v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

function compareSegmentPair(a, b) {
  const diffs = {};
  const cmp = (field, va, vb, tol = 0) => {
    if (tol > 0 && typeof va === 'number' && typeof vb === 'number') {
      if (Math.abs(va - vb) > tol) diffs[field] = { left: va, right: vb };
      return;
    }
    if (JSON.stringify(va ?? null) !== JSON.stringify(vb ?? null)) {
      diffs[field] = { left: va ?? null, right: vb ?? null };
    }
  };
  cmp('type', a.type, b.type);
  cmp('container', a.container, b.container);
  cmp('startMs', a.startMs, b.startMs, 2);
  cmp('durationMs', a.durationMs, b.durationMs, 2);
  cmp('materialStartMs', a.materialStartMs ?? 0, b.materialStartMs ?? 0, 2);
  cmp('speed', a.speed ?? 1, b.speed ?? 1, 0.001);
  cmp('volume', a.volume ?? null, b.volume ?? null, 0.1);
  cmp('fade', a.fade ?? null, b.fade ?? null);
  cmp('keyframeCount', (a.keyframes || []).length, (b.keyframes || []).length);
  if (a.type === 'text' || a.type === 'subtitle' || a.type === 'lyrics') {
    cmp('text', a.text ?? '', b.text ?? '');
  }
  if (a.type === 'video' || a.type === 'image') {
    cmp('adjust', normAdj(a.adjust), normAdj(b.adjust));
    cmp('transitionResource', a.transition?.platformResourceId ?? null, b.transition?.platformResourceId ?? null);
    cmp('transitionDurationMs', a.transition?.durationMs ?? null, b.transition?.durationMs ?? null, 35);
    cmp('localFilters', (a.localFilters || []).map((f) => ({ id: f.platformResourceId, intensity: f.intensity })), (b.localFilters || []).map((f) => ({ id: f.platformResourceId, intensity: f.intensity })));
    cmp('localEffects', (a.localEffects || []).map((e) => ({ id: e.platformResourceId, startMs: e.startMs ?? null, durationMs: e.durationMs ?? null, sliders: e.sliderParams || {} })), (b.localEffects || []).map((e) => ({ id: e.platformResourceId, startMs: e.startMs ?? null, durationMs: e.durationMs ?? null, sliders: e.sliderParams || {} })));
  }
  return diffs;
}

/**
 * Semantically compare two archives or an archive/inspection pair.
 */
export function compareArchive(leftInput, rightInput, { segIdMap = null } = {}) {
  const left = loadSide(leftInput);
  const right = loadSide(rightInput);
  const rightBySeg = new Map(right.segments.map((s) => [s.sourceSegId, s]));
  const claimedRight = new Set();
  const changed = [];
  const identical = [];
  const missingInRight = [];

  // Match by explicit segIdMap first, then by (container, type, order)
  for (const ls of left.segments) {
    let rs = null;
    if (segIdMap && ls.sourceSegId && segIdMap[ls.sourceSegId]) {
      rs = rightBySeg.get(segIdMap[ls.sourceSegId]) || null;
    }
    if (!rs) {
      rs = right.segments.find((c, i) => !claimedRight.has(i) && c.container === ls.container && c.type === ls.type && c.order === ls.order) || null;
    }
    if (!rs) {
      rs = right.segments.find((c, i) => !claimedRight.has(i) && c.container === ls.container && c.type === ls.type && Math.abs((c.startMs ?? 0) - (ls.startMs ?? 0)) <= 2) || null;
    }
    if (!rs) {
      missingInRight.push({ sourceSegId: ls.sourceSegId, type: ls.type, container: ls.container, startMs: ls.startMs, text: ls.text ?? null });
      continue;
    }
    claimedRight.add(right.segments.indexOf(rs));
    const diffs = compareSegmentPair(ls, rs);
    const entry = {
      leftSegId: ls.sourceSegId,
      rightSegId: rs.sourceSegId,
      type: ls.type,
      container: ls.container,
      order: ls.order,
    };
    if (Object.keys(diffs).length > 0) changed.push({ ...entry, diffs });
    else identical.push(entry);
  }

  const addedInRight = right.segments
    .filter((_, i) => !claimedRight.has(i))
    .map((s) => ({ sourceSegId: s.sourceSegId, type: s.type, container: s.container, startMs: s.startMs, text: s.text ?? null }));

  const canvasEqual = left.canvas?.width === right.canvas?.width && left.canvas?.height === right.canvas?.height;
  const timebaseEqual = left.timebase?.fraction === right.timebase?.fraction;
  const exactSemanticMatch = canvasEqual
    && changed.length === 0
    && missingInRight.length === 0
    && addedInRight.length === 0;

  return {
    left: { kind: left.kind, label: left.label, projectId: left.projectId, segmentCount: left.segments.length },
    right: { kind: right.kind, label: right.label, projectId: right.projectId, segmentCount: right.segments.length },
    canvasEqual,
    timebaseEqual,
    exactSemanticMatch,
    summary: {
      identicalCount: identical.length,
      changedCount: changed.length,
      missingInRightCount: missingInRight.length,
      addedInRightCount: addedInRight.length,
    },
    identical,
    changed,
    missingInRight,
    addedInRight,
  };
}
