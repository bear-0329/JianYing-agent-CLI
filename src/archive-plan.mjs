// Pure R6-A timeline scanner, 4-layer dependency classifier, rebuild-spec builder,
// and read-only archive planner (0 apply, 0 write, 0 mirror, 0 UI switch).

import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { BlueprintKitError } from './errors.mjs';
import { hashFileSha256, probeMediaFile } from './material-audit.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

const SYSTEM_FONT_PREFIXES = [
  '/System/Library/Fonts/',
  '/Library/Fonts/',
  '/Applications/VideoFusion-macOS.app/',
];

const PLATFORM_RESOURCE_TYPES = new Set([
  'transition', 'filter', 'effect', 'face_effect', 'animation', 'mask',
  'matting', 'matting_stroke', 'audio_effect', 'mix_mode', 'face_beauty',
  'body_reshape', 'eye_correct', 'smart_relight', 'lut', 'sticker', 'tone',
  'template', 'motiongraph',
]);

/**
 * Inspect root `draft_info.json`, `Timelines/project.json`, and all timeline folders
 * inside a draft directory WITHOUT mutating anything.
 */
export function inspectDraftTimelines(absDraftDir) {
  const rootInfoPath = join(absDraftDir, 'draft_info.json');
  const timelinesDir = join(absDraftDir, 'Timelines');
  const projectJsonPath = join(timelinesDir, 'project.json');
  const timelines = [];
  let mainTimelineId = null;
  let indexStatus = 'absent';
  const warnings = [];

  if (existsSync(projectJsonPath)) {
    let proj;
    try {
      proj = JSON.parse(readFileSync(projectJsonPath, 'utf8'));
      indexStatus = 'ok';
    } catch (e) {
      indexStatus = 'invalid_json';
      warnings.push({ code: 'TIMELINE_INDEX_INVALID', message: `Timelines/project.json parse error: ${e.message}` });
      return {
        indexStatus,
        mainTimelineId: null,
        hasRootDraftInfo: existsSync(rootInfoPath),
        activeTimelineCount: 0,
        multiTimelineUnsupported: false,
        timelines: [],
        warnings,
      };
    }
    mainTimelineId = typeof proj?.main_timeline_id === 'string' && proj.main_timeline_id.trim()
      ? proj.main_timeline_id.trim()
      : null;
    const listed = Array.isArray(proj?.timelines) ? proj.timelines : [];
    const seenIds = new Set();
    for (const t of listed) {
      if (!t || typeof t.id !== 'string') continue;
      seenIds.add(t.id);
      const tInfoPath = join(timelinesDir, t.id, 'draft_info.json');
      const exists = existsSync(tInfoPath);
      const isDeleted = Boolean(t.is_marked_delete);
      const isMain = t.id === mainTimelineId;
      let status;
      if (isDeleted) status = 'marked_deleted';
      else if (!exists) status = 'missing_file';
      else if (isMain) status = 'active_main';
      else status = 'active_secondary';
      timelines.push({
        id: t.id,
        name: t.name ?? null,
        isMain,
        isMarkedDelete: isDeleted,
        draftInfoExists: exists,
        status,
        path: exists ? tInfoPath : null,
      });
    }
    // Check orphan directories inside Timelines/
    if (existsSync(timelinesDir)) {
      for (const ent of readdirSync(timelinesDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || seenIds.has(ent.name)) continue;
        const orphanInfo = join(timelinesDir, ent.name, 'draft_info.json');
        if (existsSync(orphanInfo)) {
          timelines.push({
            id: ent.name,
            name: null,
            isMain: ent.name === mainTimelineId,
            isMarkedDelete: false,
            draftInfoExists: true,
            status: 'unindexed_directory',
            path: orphanInfo,
          });
        }
      }
    }
  } else if (existsSync(rootInfoPath)) {
    timelines.push({
      id: null,
      name: 'root',
      isMain: true,
      isMarkedDelete: false,
      draftInfoExists: true,
      status: 'active_main_root',
      path: rootInfoPath,
    });
  }

  const activeTimelines = timelines.filter((t) => ['active_main', 'active_main_root', 'active_secondary'].includes(t.status));
  const multiTimelineUnsupported = activeTimelines.length > 1;
  if (multiTimelineUnsupported) {
    warnings.push({
      code: 'MULTI_TIMELINE_UNSUPPORTED',
      activeCount: activeTimelines.length,
      message: `Draft has ${activeTimelines.length} active timelines; R6 P0 only archives/restores the main timeline for rebuild (other timelines are backed up read-only only).`,
    });
  }
  return {
    indexStatus,
    mainTimelineId,
    hasRootDraftInfo: existsSync(rootInfoPath),
    activeTimelineCount: activeTimelines.length,
    multiTimelineUnsupported,
    timelines,
    warnings,
  };
}

function classifyLocalAccess(filePath) {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') return { status: 'permission_denied', isSymlink: false, size: null, error: e.message };
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
      // Check if /Volumes/<vol> appears unmounted
      if (/^\/Volumes\/[^/]+/.test(filePath)) {
        const volRoot = filePath.split('/').slice(0, 3).join('/');
        if (!existsSync(volRoot)) return { status: 'volume_unavailable', isSymlink: false, size: null, error: `Volume not mounted: ${volRoot}` };
      }
      return { status: 'missing', isSymlink: false, size: null, error: e.message };
    }
    return { status: 'missing', isSymlink: false, size: null, error: e.message };
  }
  const isSymlink = lst.isSymbolicLink();
  let realPath = filePath;
  try {
    realPath = realpathSync(filePath);
  } catch (e) {
    return { status: isSymlink ? 'broken_symlink' : 'missing', isSymlink, size: null, error: e.message };
  }
  try {
    accessSync(realPath, constants.R_OK);
    const st = statSync(realPath);
    if (!st.isFile()) return { status: 'not_regular_file', isSymlink, realPath, size: null, error: 'Not a regular file' };
    return { status: 'readable', isSymlink, realPath, size: st.size, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino };
  } catch (e) {
    return { status: 'permission_denied', isSymlink, realPath, size: null, error: e.message };
  }
}

function getAvailableBytes(dirPath) {
  let probe = resolve(dirPath);
  while (!existsSync(probe)) {
    const parent = resolve(probe, '..');
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const sf = statfsSync(probe);
    return Number(sf.bavail) * Number(sf.bsize);
  } catch {
    return null;
  }
}

/**
 * Build a portable, self-contained semantic rebuild specification from a parsed
 * draft + its inventory + media entity lookup. ZERO workspace refs or temp paths
 * are required to rebuild from this spec!
 */
export function buildRebuildSpec({ parsed, inventory, mediaByAssetRef, mediaEntities }) {
  const resByRef = new Map();
  for (const r of inventory?.resources || []) {
    resByRef.set(r.assetRef, r);
  }
  const entityBySha = new Map();
  for (const e of mediaEntities || []) {
    entityBySha.set(e.sha256, e);
  }

  const mapVisual = (v, role) => {
    const res = v.assetRef ? resByRef.get(v.assetRef) : null;
    const declared = Array.isArray(res?.metadata?.slider_params) ? res.metadata.slider_params : [];
    return {
      role,
      scope: v.scope,
      segId: v.segId ?? null,
      hostSegId: v.hostSegId ?? null,
      instanceIndex: v.instanceIndex ?? 0,
      platformResourceId: v.platformResourceId ?? res?.platformResourceId ?? null,
      resourceType: v.resourceType ?? res?.normalizedKind ?? role,
      title: v.title ?? res?.title ?? null,
      ...(role === 'filter' ? { intensity: v.intensity ?? null } : {}),
      ...(role === 'effect' && v.applyType ? { applyType: v.applyType } : {}),
      ...(v.startMs !== undefined && v.startMs !== null ? { startMs: v.startMs } : {}),
      ...(v.durationMs !== undefined && v.durationMs !== null ? { durationMs: v.durationMs } : {}),
      sliderParams: v.sliderParams ? { ...v.sliderParams } : {},
      rawSliderParams: v.rawSliderParams ? { ...v.rawSliderParams } : (v.sliderParams ? { ...v.sliderParams } : {}),
      sliderValueUnit: v.sliderValueUnit ?? 'panel',
      declaredSliderParams: declared.map((sp) => ({
        key: sp.key,
        description: sp.description ?? null,
        valueRange: sp.valueRange ?? sp.value_range ?? null,
        engineValueRange: sp.engineValueRange ?? sp.engine_value_range ?? null,
      })),
      editable: v.editable !== false,
      ...(v.hasKeyframes ? { hasKeyframes: true } : {}),
    };
  };

  const segments = (parsed.segments || []).map((seg) => {
    const mediaEnt = seg.assetRef ? (mediaByAssetRef.get(seg.assetRef) || null) : null;
    const base = {
      sourceSegId: seg.segId,
      sourceXmlId: seg.xmlId,
      type: seg.type,
      container: seg.container,
      order: seg.order,
      trackRef: seg.trackRef ?? null,
      startMs: seg.startMs,
      endMs: seg.endMs,
      durationMs: seg.durationMs,
      materialStartMs: seg.materialStartMs ?? 0,
      speed: seg.speed ?? 1,
      volume: seg.volume ?? null,
      fade: seg.fade ? { ...seg.fade } : null,
      keyframes: Array.isArray(seg.keyframes) ? seg.keyframes.map((k) => ({ ...k })) : [],
      transform: seg.transform ? { ...seg.transform } : null,
      mediaSha256: mediaEnt?.sha256 ?? null,
      mediaRelativePath: mediaEnt?.relativePath ?? null,
      mediaOriginalName: mediaEnt?.safeDisplayName ?? null,
    };
    if (seg.type === 'video' || seg.type === 'image') {
      base.adjust = seg.adjust ? {
        present: Boolean(seg.adjust.present),
        explicit: { ...(seg.adjust.explicit || {}) },
        hsl: Array.isArray(seg.adjust.hsl) ? seg.adjust.hsl.map((h) => ({ ...h })) : [],
        hasKeyframes: Boolean(seg.adjust.hasKeyframes),
        editable: seg.adjust.editable !== false,
      } : null;
      base.transition = seg.transition ? {
        platformResourceId: seg.transition.platformResourceId ?? null,
        resourceType: 'transition',
        title: seg.transition.title ?? null,
        durationMs: seg.transition.durationMs ?? null,
      } : null;
      base.localFilters = (seg.localFilters || []).map((f) => mapVisual(f, 'filter'));
      base.localEffects = (seg.localEffects || []).map((e) => mapVisual(e, 'effect'));
    }
    if (seg.type === 'text' || seg.type === 'subtitle' || seg.type === 'lyrics') {
      base.text = seg.text ?? '';
      base.subs = Array.isArray(seg.subs) ? seg.subs.map((s) => ({ ...s })) : [];
      base.style = seg.style ? { ...seg.style } : null;
      base.hasTemplate = Boolean(seg.hasTemplate);
      base.hasKeywords = Boolean(seg.hasKeywords);
      base.hasRangeStyles = Boolean(seg.hasRangeStyles);
      base.editablePlainText = Boolean(seg.editablePlainText);
      base.editablePlainSubtitle = Boolean(seg.editablePlainSubtitle);
    }
    return base;
  });

  const standaloneFilters = (parsed.filters || []).filter((f) => f.scope === 'range').map((f) => mapVisual(f, 'filter'));
  const standaloneEffects = (parsed.effects || []).filter((e) => e.scope === 'range').map((e) => mapVisual(e, 'effect'));
  const readonlyAdjustments = (parsed.adjustments || []).map((a) => ({
    sourceSegId: a.segId ?? null,
    startMs: a.startMs ?? null,
    durationMs: a.durationMs ?? null,
    readOnly: true,
    adjust: a.adjust ?? null,
    filter: a.filter ?? null,
    smartColor: a.smartColor ?? null,
  }));

  return {
    schemaVersion: 'jianying-rebuild-spec/v1',
    canvas: { ...(parsed.canvas || {}) },
    timebase: { ...(parsed.timebase || { verified: false, fps: null, fraction: null }) },
    timing: {
      unit: 'ms',
      mainDurationMs: parsed.timing?.mainDurationMs ?? null,
      durationMs: parsed.timing?.durationMs ?? null,
    },
    counts: { ...(parsed.counts || {}) },
    segments,
    standaloneFilters,
    standaloneEffects,
    readonlyAdjustments,
    unknownNodes: Array.isArray(parsed.unknownNodes) ? parsed.unknownNodes : [],
  };
}

/**
 * Pure/read-only R6-A archive planner.
 * Computes 4-layer dependencies, deduplicated media entities, platform/font/unsupported
 * risks, disk space budget, and whether archiving/migration is executable.
 */
export async function buildArchivePlan({
  parsed,
  inventory,
  draftDir,
  projectId = null,
  destParentDir = null,
  mode = 'deep',
  skipFfprobe = false,
} = {}) {
  if (!parsed || !inventory) throw fail('INVALID_OPTIONS', 'parsed and inventory are required for buildArchivePlan');
  if (mode !== 'quick' && mode !== 'deep') throw fail('INVALID_OPTIONS', 'mode must be "quick" or "deep"');

  const timelines = inspectDraftTimelines(draftDir);
  const blockReasons = [];
  const riskItems = [];
  const localMediaFiles = [];
  const fontDependencies = [];
  const platformDependencies = [];
  const readonlyItems = [];
  const unknownItems = [];
  const missingDependencies = [];

  if (timelines.multiTimelineUnsupported) {
    riskItems.push({
      code: 'MULTI_TIMELINE_UNSUPPORTED',
      severity: 'warning',
      message: `Draft has ${timelines.activeTimelineCount} active timelines; only main timeline is covered in rebuild-spec.`,
    });
  }
  if (Array.isArray(inventory.unresolvedXmlRefs) && inventory.unresolvedXmlRefs.length > 0) {
    for (const u of inventory.unresolvedXmlRefs) {
      missingDependencies.push({ kind: 'unresolved_xml_ref', ...u });
      blockReasons.push(`Unresolved XML reference "${u.assetRef}" at ${u.fieldPath}`);
    }
  }
  if (Array.isArray(inventory.unknownReferences) && inventory.unknownReferences.length > 0) {
    for (const ur of inventory.unknownReferences) {
      unknownItems.push(ur);
      riskItems.push({ code: 'UNKNOWN_REFERENCE_ATTR', severity: 'warning', ...ur });
    }
  }
  if (Array.isArray(parsed.adjustments) && parsed.adjustments.length > 0) {
    for (const adj of parsed.adjustments) {
      readonlyItems.push({ kind: 'standalone_adjustment', segId: adj.segId, startMs: adj.startMs, durationMs: adj.durationMs, reason: 'Standalone <adjustment> is read-only' });
      riskItems.push({ code: 'READONLY_ADJUSTMENT', severity: 'warning', segId: adj.segId });
    }
  }
  if (Array.isArray(parsed.unknownNodes) && parsed.unknownNodes.length > 0) {
    for (const un of parsed.unknownNodes) {
      unknownItems.push(un);
      riskItems.push({ code: 'UNKNOWN_NODE', severity: 'warning', ...un });
    }
  }
  for (const eff of parsed.effects || []) {
    if (eff.scope === 'range' && eff.applyType === 'global') {
      riskItems.push({
        code: 'GLOBAL_EFFECT_BLURS_OVERLAYS',
        severity: 'info',
        segId: eff.segId,
        platformResourceId: eff.platformResourceId,
        message: 'Standalone global effect applies to overlays (badge/title/subtitle) as well as main track.',
      });
    }
  }

  // Classify every resource used by the draft (4-layer map: path -> entity -> assetRef -> usages)
  const usedAssetRefs = new Set((inventory.usages || []).map((u) => u.assetRef));
  const resByRef = new Map((inventory.resources || []).map((r) => [r.assetRef, r]));
  const fileEntitiesBySha = new Map();
  const quickFiles = [];
  let referencedLogicalBytes = 0;

  for (const res of inventory.resources || []) {
    const usages = (inventory.usages || []).filter((u) => u.assetRef === res.assetRef);
    const isReferenced = usedAssetRefs.has(res.assetRef) || usages.length > 0;
    const isFont = res.normalizedKind === 'font';
    const isPlatform = res.source === 'vimo' || res.source === 'template' || PLATFORM_RESOURCE_TYPES.has(res.normalizedKind);

    if (isFont) {
      const isSystem = Boolean(res.path && SYSTEM_FONT_PREFIXES.some((p) => res.path.startsWith(p)));
      fontDependencies.push({
        assetRef: res.assetRef,
        title: res.title,
        source: res.source,
        platformResourceId: res.platformResourceId,
        path: res.path,
        strategy: isSystem ? 'system_or_app_font_register' : (res.source === 'local' ? 'copy_local_font' : 'rebind_platform_font'),
        isReferenced,
        usageCount: usages.length,
      });
      continue;
    }

    if (isPlatform) {
      if (!isReferenced) continue;
      platformDependencies.push({
        assetRef: res.assetRef,
        type: res.normalizedKind,
        platformResourceId: res.platformResourceId,
        lyraResource: res.lyraResource,
        title: res.title,
        strategy: 'rebind_platform_resource',
        availabilityStatus: 'unknown',
        usageCount: usages.length,
        segmentIds: usages.map((u) => u.segId || u.xmlId).filter(Boolean),
        note: 'Platform resource ID is NOT bundled; target environment must rebind & hold entitlement.',
      });
      continue;
    }

    // Local media (video, image, audio, sound)
    if (!isReferenced) continue; // NEVER copy unreferenced sibling/unused resources
    if (!res.path) {
      missingDependencies.push({
        kind: 'empty_local_path',
        assetRef: res.assetRef,
        normalizedKind: res.normalizedKind,
        affectedSegIds: usages.map((u) => u.segId || u.xmlId).filter(Boolean),
      });
      blockReasons.push(`Local resource "${res.assetRef}" has no path`);
      continue;
    }

    const access = classifyLocalAccess(res.path);
    if (access.status !== 'readable') {
      missingDependencies.push({
        kind: access.status,
        assetRef: res.assetRef,
        path: res.path,
        normalizedKind: res.normalizedKind,
        error: access.error,
        affectedSegIds: usages.map((u) => u.segId || u.xmlId).filter(Boolean),
      });
      blockReasons.push(`Required local media ${access.status}: ${res.path}`);
      continue;
    }

    referencedLogicalBytes += access.size * Math.max(1, usages.filter((u) => u.isDirectMedia).length);
    const ext = extname(access.realPath || res.path).toLowerCase() || (res.normalizedKind === 'image' ? '.png' : res.normalizedKind === 'audio' ? '.wav' : '.mp4');
    const safeName = basename(res.path).replace(/[\/\\:\0]+/g, '_');

    if (mode === 'quick') {
      quickFiles.push({
        assetRef: res.assetRef,
        originalPath: res.path,
        canonicalPath: access.realPath,
        isSymlink: access.isSymlink,
        normalizedKind: res.normalizedKind,
        size: access.size,
        mtimeMs: access.mtimeMs,
        safeDisplayName: safeName,
        usageCount: usages.length,
        segmentIds: usages.map((u) => u.segId).filter(Boolean),
        strategy: 'copy_local_media',
      });
      continue;
    }

    // Deep mode: streaming SHA-256 + optional FFprobe
    const sha256 = await hashFileSha256(access.realPath);
    let probe = null;
    if (!skipFfprobe && (res.normalizedKind === 'video' || res.normalizedKind === 'audio')) {
      try { probe = await probeMediaFile(access.realPath); } catch { probe = null; }
    }
    const existing = fileEntitiesBySha.get(sha256);
    if (existing) {
      if (!existing.assetRefs.includes(res.assetRef)) existing.assetRefs.push(res.assetRef);
      if (!existing.originalPaths.includes(res.path)) existing.originalPaths.push(res.path);
      if (!existing.canonicalPaths.includes(access.realPath)) existing.canonicalPaths.push(access.realPath);
      for (const u of usages) {
        if (u.segId && !existing.segmentIds.includes(u.segId)) existing.segmentIds.push(u.segId);
        existing.usages.push({
          segId: u.segId,
          xmlId: u.xmlId,
          nodeType: u.nodeType,
          container: u.container,
          materialStartMs: u.materialStartMs,
          materialEndMs: u.materialEndMs,
          startMs: u.startMs,
          endMs: u.endMs,
          durationMs: u.timelineDurationMs,
          speed: u.speed,
        });
      }
      if (access.isSymlink) existing.hadSymlinkSource = true;
    } else {
      const entity = {
        sha256,
        prefix: sha256.slice(0, 8),
        relativePath: `media/${sha256.slice(0, 8)}/${sha256}${ext}`,
        ext,
        safeDisplayName: safeName,
        normalizedKind: res.normalizedKind,
        size: access.size,
        mtimeMs: access.mtimeMs,
        hadSymlinkSource: access.isSymlink,
        assetRefs: [res.assetRef],
        originalPaths: [res.path],
        canonicalPaths: [access.realPath],
        segmentIds: usages.map((u) => u.segId).filter(Boolean),
        usages: usages.map((u) => ({
          segId: u.segId,
          xmlId: u.xmlId,
          nodeType: u.nodeType,
          container: u.container,
          materialStartMs: u.materialStartMs,
          materialEndMs: u.materialEndMs,
          startMs: u.startMs,
          endMs: u.endMs,
          durationMs: u.timelineDurationMs,
          speed: u.speed,
        })),
        probe,
        strategy: 'copy_local_media',
      };
      fileEntitiesBySha.set(sha256, entity);
      localMediaFiles.push(entity);
    }
  }

  // Deduplicate platformDependencies by (type, platformResourceId)
  const platDedup = new Map();
  for (const pd of platformDependencies) {
    const k = `${pd.type}:${pd.platformResourceId || pd.lyraResource || pd.assetRef}`;
    if (!platDedup.has(k)) platDedup.set(k, { ...pd, segmentIds: [...pd.segmentIds] });
    else {
      const prev = platDedup.get(k);
      prev.usageCount += pd.usageCount;
      for (const id of pd.segmentIds) if (!prev.segmentIds.includes(id)) prev.segmentIds.push(id);
    }
  }
  const uniquePlatformDeps = Array.from(platDedup.values());

  // Compute physical & space budget
  const uniquePhysicalBytes = mode === 'deep'
    ? localMediaFiles.reduce((sum, e) => sum + e.size, 0)
    : (() => {
        const seenIno = new Set();
        let total = 0;
        for (const f of quickFiles) {
          const k = f.canonicalPath;
          if (!seenIno.has(k)) { seenIno.add(k); total += f.size; }
        }
        return total;
      })();

  const estimatedOverheadBytes = 2 * 1024 * 1024; // metadata + backup JSONs + SRT
  const estimatedArchiveBytes = uniquePhysicalBytes + estimatedOverheadBytes;
  const estimatedRestoreBytes = uniquePhysicalBytes + estimatedOverheadBytes;
  const availableBytes = destParentDir ? getAvailableBytes(destParentDir) : null;
  if (availableBytes !== null && availableBytes < estimatedArchiveBytes) {
    blockReasons.push(`Insufficient disk space at ${destParentDir} (need ~${estimatedArchiveBytes}B, available ${availableBytes}B)`);
  }

  // Build path-alias & direct-usage counts
  const distinctOriginalPaths = new Set(
    mode === 'deep'
      ? localMediaFiles.flatMap((e) => e.originalPaths)
      : quickFiles.map((f) => f.originalPath),
  );
  const directMediaUsageCount = (inventory.usages || []).filter((u) => u.isDirectMedia && resByRef.get(u.assetRef)?.source === 'local').length;
  const sameNameDiffContent = [];
  if (mode === 'deep') {
    const byName = new Map();
    for (const e of localMediaFiles) {
      for (const op of e.originalPaths) {
        const bn = basename(op);
        const set = byName.get(bn) || new Set();
        set.add(e.sha256);
        byName.set(bn, set);
      }
    }
    for (const [name, shas] of byName.entries()) {
      if (shas.size > 1) sameNameDiffContent.push({ fileName: name, sha256s: Array.from(shas) });
    }
  }

  const planId = `r6plan-${createHash('sha256').update(`${projectId || draftDir}:${parsed.state?.stateHash || ''}:${Date.now()}:${randomUUID()}`).digest('hex').slice(0, 12)}`;
  const executable = blockReasons.length === 0;

  return {
    planId,
    dryRun: true,
    mode,
    projectId,
    draftDir,
    stateHash: parsed.state?.stateHash ?? null,
    canonicalDraftInfoPath: parsed.state?.canonicalDraftInfoPath ?? null,
    canonicalSource: parsed.state?.canonicalSource ?? null,
    timelineId: parsed.timelineId ?? timelines.mainTimelineId ?? null,
    canvas: parsed.canvas,
    timebase: parsed.timebase,
    timelines,
    executable,
    blockReasons,
    riskItems,
    summary: {
      localMediaPathCount: distinctOriginalPaths.size,
      uniqueMediaEntityCount: mode === 'deep' ? localMediaFiles.length : null,
      directMediaUsageCount,
      deduplicatedEntitySavingsBytes: Math.max(0, referencedLogicalBytes - uniquePhysicalBytes),
      uniquePhysicalBytes,
      referencedLogicalBytes,
      estimatedArchiveBytes,
      estimatedRestoreBytes,
      availableBytes,
      platformDependencyCount: uniquePlatformDeps.length,
      fontDependencyCount: fontDependencies.filter((f) => f.isReferenced).length,
      missingDependencyCount: missingDependencies.length,
      readonlyItemCount: readonlyItems.length,
      unknownItemCount: unknownItems.length,
      sameNameDiffContentCount: sameNameDiffContent.length,
    },
    mediaEntities: mode === 'deep' ? localMediaFiles : quickFiles,
    sameNameDiffContent,
    platformDependencies: uniquePlatformDeps,
    fontDependencies,
    missingDependencies,
    readonlyItems,
    unknownItems,
    commitStats: {
      applyAttempts: 0, applySucceeded: 0,
      writeAttempts: 0, writeSucceeded: 0,
      mirrorAttempts: 0, mirrorSucceeded: 0,
      mirrorStatus: 'not_applicable', persisted: false,
    },
  };
}
