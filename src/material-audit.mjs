// R3-B File health auditing, content deduplication, incremental manifest diffing,
// R3-C read-only relink candidate search, relink planner, and span-preserving
// XML relink updater. Zero external dependencies; never deletes/moves user files.

import { createHash } from 'node:crypto';
import {
  accessSync,
  constants as FS_CONSTANTS,
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { BlueprintKitError } from './errors.mjs';
import { escapeXmlAttrValue, parseXmlElementTree } from './draft-xml.mjs';
import { canonicalizeLocalPath } from './material-inventory.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

/** Stream SHA-256 hash of a file without loading large videos into memory. */
export function hashFileSha256(absPath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(absPath);
    stream.on('error', rejectPromise);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

function parseFrameRate(raw) {
  if (typeof raw !== 'string' || !raw.includes('/')) return null;
  const [n, d] = raw.split('/').map(Number);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null;
  return Math.round((n / d) * 1000) / 1000;
}

/** Async bounded-timeout FFprobe inspection of media streams and format. */
export function probeMediaFile(absPath, { ffprobePath = 'ffprobe', timeoutMs = 15000 } = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      ffprobePath,
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', absPath],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolvePromise({
            ok: false,
            errorCode: err.code === 'ENOENT' ? 'FFPROBE_NOT_FOUND' : (err.killed ? 'FFPROBE_TIMEOUT' : 'FFPROBE_FAILED'),
            error: err.message,
          });
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const vStream = streams.find((s) => s.codec_type === 'video') || null;
          const aStream = streams.find((s) => s.codec_type === 'audio') || null;
          const durSec = Number.parseFloat(parsed?.format?.duration);
          resolvePromise({
            ok: true,
            durationMs: Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : null,
            formatName: parsed?.format?.format_name ?? null,
            hasVideo: Boolean(vStream),
            hasAudio: Boolean(aStream),
            width: vStream && Number.isFinite(Number(vStream.width)) ? Number(vStream.width) : null,
            height: vStream && Number.isFinite(Number(vStream.height)) ? Number(vStream.height) : null,
            fps: vStream ? parseFrameRate(vStream.avg_frame_rate || vStream.r_frame_rate) : null,
            videoCodec: vStream?.codec_name ?? null,
            audioCodec: aStream?.codec_name ?? null,
            audioSampleRate: aStream && Number.isFinite(Number(aStream.sample_rate)) ? Number(aStream.sample_rate) : null,
            audioChannels: aStream && Number.isFinite(Number(aStream.channels)) ? Number(aStream.channels) : null,
          });
        } catch (parseErr) {
          resolvePromise({ ok: false, errorCode: 'FFPROBE_PARSE_ERROR', error: parseErr.message });
        }
      },
    );
  });
}

/** Classify local file accessibility into granular R3-B health states. */
export function classifyLocalFileAccess(rawPath) {
  const normalized = resolve(rawPath);
  // Check macOS external/network volume availability first
  const volMatch = /^\/Volumes\/([^/]+)(?:\/|$)/.exec(normalized);
  if (volMatch) {
    const volRoot = `/Volumes/${volMatch[1]}`;
    if (!existsSync(volRoot)) {
      return {
        status: 'volume_unavailable',
        readable: false,
        exists: false,
        volumeRoot: volRoot,
        errorCode: 'VOLUME_UNAVAILABLE',
        error: `Mounted volume "${volRoot}" is not available`,
      };
    }
  }
  let lst;
  try {
    lst = lstatSync(normalized);
  } catch (err) {
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      return { status: 'permission_denied', readable: false, exists: null, errorCode: err.code, error: err.message };
    }
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return { status: 'missing', readable: false, exists: false, errorCode: err.code, error: err.message };
    }
    return { status: 'unreadable', readable: false, exists: null, errorCode: err.code || 'STAT_ERROR', error: err.message };
  }

  let st;
  let canonicalPath = normalized;
  try {
    st = statSync(normalized);
    canonicalPath = realpathSync(normalized);
  } catch (err) {
    if (err.code === 'ENOENT' && lst.isSymbolicLink()) {
      return {
        status: 'missing',
        readable: false,
        exists: false,
        isSymlink: true,
        errorCode: 'BROKEN_SYMLINK',
        error: `Broken symlink at ${normalized}`,
      };
    }
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      return { status: 'permission_denied', readable: false, exists: true, isSymlink: lst.isSymbolicLink(), errorCode: err.code, error: err.message };
    }
    return { status: 'unreadable', readable: false, exists: true, errorCode: err.code || 'STAT_ERROR', error: err.message };
  }

  if (!st.isFile()) {
    return { status: 'unreadable', readable: false, exists: true, errorCode: 'NOT_A_FILE', error: `Path is not a regular file: ${normalized}` };
  }

  try {
    accessSync(normalized, FS_CONSTANTS.R_OK);
  } catch (err) {
    return {
      status: 'permission_denied',
      readable: false,
      exists: true,
      isSymlink: lst.isSymbolicLink(),
      canonicalPath,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      errorCode: err.code || 'EACCES',
      error: err.message,
    };
  }

  return {
    status: 'readable',
    readable: true,
    exists: true,
    isSymlink: lst.isSymbolicLink(),
    canonicalPath,
    devIno: `${st.dev}:${st.ino}`,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    errorCode: null,
    error: null,
  };
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function isPathInsideRoots(absPath, roots) {
  if (!roots || !roots.length) return true;
  const target = resolve(absPath);
  for (const r of roots) {
    const base = resolve(r);
    const rel = relative(base, target);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true;
  }
  return false;
}

function indexBaselineManifest(baselineManifest) {
  const byPath = new Map();
  const byAssetRef = new Map();
  if (!baselineManifest || typeof baselineManifest !== 'object') return { byPath, byAssetRef };
  const entries = Array.isArray(baselineManifest.files)
    ? baselineManifest.files
    : (Array.isArray(baselineManifest.entries) ? baselineManifest.entries : []);
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    if (e.canonicalPath) byPath.set(e.canonicalPath, e);
    if (Array.isArray(e.originalPaths)) {
      for (const p of e.originalPaths) byPath.set(p, e);
    }
    if (e.path) byPath.set(e.path, e);
    if (Array.isArray(e.assetRefs)) {
      for (const ref of e.assetRefs) byAssetRef.set(ref, e);
    }
    if (e.assetRef) byAssetRef.set(e.assetRef, e);
  }
  return { byPath, byAssetRef };
}

/**
 * Audit all materials in an inventory (R3-B).
 * - mode='quick': stat-only health check, zero full-file hashing.
 * - mode='deep': SHA-256 + FFprobe within bounded concurrency/timeout/maxFiles,
 *   incremental cache reuse when baselineManifest matches (canonicalPath, size, mtimeMs)
 *   unless forceRehash=true.
 */
export async function auditMaterials(inventory, {
  mode = 'quick',
  allowedRoots = null,
  filterPaths = null,
  includePaths = null,
  baselineManifest = null,
  forceRehash = false,
  concurrency = 4,
  probeTimeoutMs = 15000,
  maxFiles = 500,
  ffprobePath = 'ffprobe',
  skipFfprobe = false,
} = {}) {
  if (mode !== 'quick' && mode !== 'deep') {
    throw fail('INVALID_OPTIONS', `mode must be "quick" or "deep" (got ${mode})`);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw fail('INVALID_OPTIONS', 'concurrency must be an integer between 1 and 16');
  }
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 5000) {
    throw fail('INVALID_OPTIONS', 'maxFiles must be an integer between 1 and 5000');
  }

  const startedAt = Date.now();
  const baseline = indexBaselineManifest(baselineManifest);
  const filterSet = Array.isArray(filterPaths) && filterPaths.length
    ? new Set(filterPaths.map((p) => canonicalizeLocalPath(p).canonicalPath))
    : null;

  // Build candidate list: all local files from inventory (optionally narrowed by filterPaths),
  // plus any extra external comparison paths passed via includePaths (marked fromInventory: false).
  const targetFiles = [];
  const seenKeys = new Set();
  for (const f of inventory.files || []) {
    if (filterSet && !filterSet.has(f.canonicalPath) && !f.originalPaths.some((p) => filterSet.has(resolve(p)))) {
      continue;
    }
    targetFiles.push({
      fromInventory: true,
      fileKey: f.fileKey,
      canonicalPath: f.canonicalPath,
      originalPaths: [...f.originalPaths],
      assetRefs: [...f.assetRefs],
      segmentIds: [...f.segmentIds],
      normalizedKind: f.normalizedKind,
      usageCount: f.usageCount,
      mediaDurationMs: f.mediaDurationMs,
    });
    seenKeys.add(f.canonicalPath);
  }
  // If caller explicitly passed extra paths in includePaths (e.g. comparison copies), audit them separately
  // marked `fromInventory: false` so used vs external search items are NEVER mixed in counts!
  if (Array.isArray(includePaths)) {
    for (const rawP of includePaths) {
      if (typeof rawP !== 'string' || !isAbsolute(rawP)) continue;
      const canon = canonicalizeLocalPath(rawP).canonicalPath;
      if (seenKeys.has(canon)) continue;
      seenKeys.add(canon);
      targetFiles.push({
        fromInventory: false,
        fileKey: canon,
        canonicalPath: canon,
        originalPaths: [rawP],
        assetRefs: [],
        segmentIds: [],
        normalizedKind: 'external_candidate',
        usageCount: 0,
        mediaDurationMs: null,
      });
    }
  }

  const truncated = targetFiles.length > maxFiles;
  const boundedTargets = truncated ? targetFiles.slice(0, maxFiles) : targetFiles;

  let cacheHits = 0;
  let hashedCount = 0;
  let probedCount = 0;

  const auditedFiles = await runWithConcurrency(boundedTargets, concurrency, async (item) => {
    const primaryPath = item.originalPaths[0] || item.canonicalPath;
    if (allowedRoots && !isPathInsideRoots(primaryPath, allowedRoots)) {
      return {
        ...item,
        fileName: basename(primaryPath),
        health: 'outside_allowed_roots',
        readable: false,
        contentVerification: 'not_checked',
        sha256: null,
        size: null,
        mtimeMs: null,
        devIno: null,
        probe: null,
        cacheHit: false,
        affectedSegIds: item.segmentIds,
      };
    }

    const access = classifyLocalFileAccess(primaryPath);
    const prev = baseline.byPath.get(item.canonicalPath)
      || item.originalPaths.map((p) => baseline.byPath.get(p)).find(Boolean)
      || item.assetRefs.map((r) => baseline.byAssetRef.get(r)).find(Boolean)
      || null;

    let health = access.status;
    let sha256 = null;
    let probe = null;
    let cacheHit = false;
    let contentVerification = 'unverified_quick_mode';
    let contentChanged = false;
    let changeReasons = [];

    if (!access.readable) {
      contentVerification = 'file_not_readable';
      // Still surface previous sha256 for downstream relink planning
      return {
        ...item,
        fileName: basename(primaryPath),
        canonicalPath: access.canonicalPath || item.canonicalPath,
        isSymlink: Boolean(access.isSymlink),
        health,
        readable: false,
        errorCode: access.errorCode,
        error: access.error,
        size: access.size ?? null,
        mtimeMs: access.mtimeMs ?? null,
        devIno: null,
        sha256: null,
        baselineSha256: prev?.sha256 ?? null,
        baselineSize: prev?.size ?? null,
        contentVerification,
        contentChanged: false,
        changeReasons: [],
        probe: null,
        cacheHit: false,
        affectedSegIds: item.segmentIds,
      };
    }

    // Check quick-mode change hints against baseline without claiming byte identity
    if (prev) {
      if (Number.isInteger(prev.size) && prev.size !== access.size) {
        contentChanged = true;
        changeReasons.push(`size_changed:${prev.size}->${access.size}`);
      }
      if (mode === 'quick') {
        contentVerification = contentChanged
          ? 'size_changed_needs_deep_rehash'
          : 'unverified_quick_mode_stat_only';
      }
    } else if (mode === 'quick') {
      contentVerification = 'unverified_no_baseline';
    }

    if (mode === 'deep') {
      const canReuseCache = Boolean(
        !forceRehash
        && prev
        && typeof prev.sha256 === 'string'
        && prev.sha256.length === 64
        && prev.size === access.size
        && prev.mtimeMs === access.mtimeMs
        && prev.canonicalPath === access.canonicalPath,
      );
      if (canReuseCache) {
        sha256 = prev.sha256;
        probe = prev.probe ?? null;
        cacheHit = true;
        cacheHits += 1;
        contentVerification = 'verified_cache_hit';
      } else {
        try {
          sha256 = await hashFileSha256(access.canonicalPath);
          hashedCount += 1;
        } catch (hashErr) {
          health = 'unreadable';
          contentVerification = 'hash_failed';
          return {
            ...item,
            fileName: basename(primaryPath),
            canonicalPath: access.canonicalPath,
            isSymlink: Boolean(access.isSymlink),
            health,
            readable: false,
            errorCode: hashErr.code || 'HASH_FAILED',
            error: hashErr.message,
            size: access.size,
            mtimeMs: access.mtimeMs,
            devIno: access.devIno,
            sha256: null,
            baselineSha256: prev?.sha256 ?? null,
            contentVerification,
            contentChanged: false,
            changeReasons: [],
            probe: null,
            cacheHit: false,
            affectedSegIds: item.segmentIds,
          };
        }

        if (!skipFfprobe) {
          probe = await probeMediaFile(access.canonicalPath, { ffprobePath, timeoutMs: probeTimeoutMs });
          probedCount += 1;
        }

        if (prev?.sha256) {
          if (prev.sha256 !== sha256) {
            contentChanged = true;
            health = 'changed';
            changeReasons.push(`sha256_changed:${prev.sha256.slice(0, 12)}->${sha256.slice(0, 12)}`);
            contentVerification = 'content_changed';
          } else {
            contentVerification = 'verified_unchanged';
          }
        } else {
          contentVerification = 'hashed_no_baseline';
        }
      }
    } else if (contentChanged) {
      health = 'changed';
    }

    // Cross-check duration consistency between resource_map and FFprobe when available
    let durationMismatchMs = null;
    if (probe?.ok && Number.isFinite(probe.durationMs) && Number.isFinite(item.mediaDurationMs)) {
      const delta = Math.abs(probe.durationMs - item.mediaDurationMs);
      if (delta > 100) durationMismatchMs = delta;
    }

    return {
      ...item,
      fileName: basename(primaryPath),
      canonicalPath: access.canonicalPath,
      isSymlink: Boolean(access.isSymlink),
      health,
      readable: true,
      errorCode: null,
      error: null,
      size: access.size,
      mtimeMs: access.mtimeMs,
      devIno: access.devIno,
      sha256,
      baselineSha256: prev?.sha256 ?? null,
      contentVerification,
      contentChanged,
      changeReasons,
      probe,
      ...(durationMismatchMs !== null ? { durationMismatchMs } : {}),
      cacheHit,
      affectedSegIds: item.segmentIds,
    };
  });

  // Also classify non-local resources and unresolved XML refs as distinct items
  const nonLocalResources = (inventory.resources || [])
    .filter((r) => r.source !== 'local')
    .map((r) => ({
      assetRef: r.assetRef,
      rawType: r.rawType,
      normalizedKind: r.normalizedKind,
      source: r.source,
      platformResourceId: r.platformResourceId,
      health: 'non_local',
      affectedSegIds: r.segmentIds,
    }));

  const unresolvedReferences = (inventory.diagnostics?.unresolvedXmlRefs || []).map((u) => ({
    assetRef: u.assetRef,
    health: 'unresolved_ref',
    fieldPath: u.fieldPath,
    affectedSegIds: u.segId ? [u.segId] : [],
    xmlId: u.xmlId,
  }));

  // Deduplication & alias analysis (read-only: NEVER deletes or merges!)
  const byDevIno = new Map();
  const bySha256 = new Map();
  const byName = new Map();
  const bySize = new Map();

  for (const f of auditedFiles) {
    if (!f.readable) continue;
    if (f.devIno) {
      const list = byDevIno.get(f.devIno) || [];
      list.push(f);
      byDevIno.set(f.devIno, list);
    }
    if (f.sha256) {
      const list = bySha256.get(f.sha256) || [];
      list.push(f);
      bySha256.set(f.sha256, list);
    }
    const nameList = byName.get(f.fileName) || [];
    nameList.push(f);
    byName.set(f.fileName, nameList);
    if (Number.isInteger(f.size)) {
      const sizeList = bySize.get(f.size) || [];
      sizeList.push(f);
      bySize.set(f.size, sizeList);
    }
  }

  const pathAliasGroups = [];
  for (const f of auditedFiles) {
    if (f.originalPaths.length > 1 || f.isSymlink) {
      pathAliasGroups.push({
        canonicalPath: f.canonicalPath,
        devIno: f.devIno,
        originalPaths: f.originalPaths,
        isSymlink: f.isSymlink,
        assetRefs: f.assetRefs,
      });
    }
  }

  const contentDuplicateGroups = [];
  for (const [sha, list] of bySha256.entries()) {
    const distinctPhysical = new Map();
    for (const f of list) distinctPhysical.set(f.devIno || f.canonicalPath, f);
    if (distinctPhysical.size > 1) {
      const copies = Array.from(distinctPhysical.values());
      contentDuplicateGroups.push({
        sha256: sha,
        size: copies[0].size,
        copyCount: copies.length,
        reclaimableBytesEstimate: (copies.length - 1) * (copies[0].size ?? 0),
        files: copies.map((c) => ({
          canonicalPath: c.canonicalPath,
          fromInventory: c.fromInventory,
          assetRefs: c.assetRefs,
          affectedSegIds: c.affectedSegIds,
        })),
      });
    }
  }

  const sameNameDifferentContent = [];
  for (const [name, list] of byName.entries()) {
    if (list.length < 2) continue;
    const distinctPaths = new Set(list.map((f) => f.canonicalPath));
    if (distinctPaths.size < 2) continue;
    const hashes = new Set(list.map((f) => f.sha256).filter(Boolean));
    const sizes = new Set(list.map((f) => f.size));
    if (hashes.size > 1 || (hashes.size === 0 && sizes.size > 1)) {
      sameNameDifferentContent.push({
        fileName: name,
        verifiedByHash: hashes.size > 1,
        files: list.map((f) => ({
          canonicalPath: f.canonicalPath,
          size: f.size,
          sha256: f.sha256,
          fromInventory: f.fromInventory,
          assetRefs: f.assetRefs,
        })),
      });
    }
  }

  const sameSizeDifferentContent = [];
  for (const [sz, list] of bySize.entries()) {
    if (list.length < 2) continue;
    const hashes = new Set(list.map((f) => f.sha256).filter(Boolean));
    if (hashes.size > 1) {
      sameSizeDifferentContent.push({
        size: sz,
        files: list.map((f) => ({
          canonicalPath: f.canonicalPath,
          fileName: f.fileName,
          sha256: f.sha256,
          fromInventory: f.fromInventory,
        })),
      });
    }
  }

  // Separate inventory-used files from external comparison paths in byte totals
  const inventoryFiles = auditedFiles.filter((f) => f.fromInventory);
  const externalFiles = auditedFiles.filter((f) => !f.fromInventory);
  const uniquePhysicalInventory = new Map();
  let referencedLogicalBytes = 0;
  for (const f of inventoryFiles) {
    if (Number.isInteger(f.size)) {
      uniquePhysicalInventory.set(f.devIno || f.canonicalPath, f.size);
      referencedLogicalBytes += f.size * Math.max(1, f.usageCount);
    }
  }
  const uniquePhysicalBytes = Array.from(uniquePhysicalInventory.values()).reduce((a, b) => a + b, 0);

  const anomalies = [
    ...inventoryFiles
      .filter((f) => f.health !== 'readable')
      .map((f) => ({
        projectId: inventory.projectId,
        fileKey: f.fileKey,
        canonicalPath: f.canonicalPath,
        assetRefs: f.assetRefs,
        health: f.health,
        errorCode: f.errorCode,
        changeReasons: f.changeReasons,
        affectedSegIds: f.affectedSegIds,
      })),
    ...unresolvedReferences.map((u) => ({
      projectId: inventory.projectId,
      fileKey: null,
      canonicalPath: null,
      assetRefs: [u.assetRef],
      health: 'unresolved_ref',
      errorCode: 'UNRESOLVED_XML_REF',
      affectedSegIds: u.affectedSegIds,
    })),
  ];

  // Build externalizable manifest (for saving outside draftDir, NEVER inside draftDir)
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    projectId: inventory.projectId,
    timelineId: inventory.timelineId,
    draftStateHash: inventory.state?.stateHash ?? null,
    mode,
    files: inventoryFiles.map((f) => ({
      fileKey: f.fileKey,
      canonicalPath: f.canonicalPath,
      originalPaths: f.originalPaths,
      assetRefs: f.assetRefs,
      segmentIds: f.segmentIds,
      normalizedKind: f.normalizedKind,
      health: f.health,
      size: f.size,
      mtimeMs: f.mtimeMs,
      sha256: f.sha256,
      probe: f.probe,
    })),
  };

  return {
    projectId: inventory.projectId,
    draftDir: inventory.draftDir,
    timelineId: inventory.timelineId,
    stateHash: inventory.state?.stateHash ?? null,
    mode,
    elapsedMs: Date.now() - startedAt,
    quickModeNote: mode === 'quick'
      ? 'quick 模式仅做 stat/可读性检查，未计算全量 SHA-256；无法证明文件内容一致或未被同大小替换，请使用 deep 模式核验内容指纹。'
      : null,
    summary: {
      inventoryFileCount: inventoryFiles.length,
      externalCandidateCount: externalFiles.length,
      nonLocalResourceCount: nonLocalResources.length,
      unresolvedRefCount: unresolvedReferences.length,
      readableCount: inventoryFiles.filter((f) => f.health === 'readable').length,
      missingCount: inventoryFiles.filter((f) => f.health === 'missing').length,
      permissionDeniedCount: inventoryFiles.filter((f) => f.health === 'permission_denied').length,
      volumeUnavailableCount: inventoryFiles.filter((f) => f.health === 'volume_unavailable').length,
      changedCount: inventoryFiles.filter((f) => f.health === 'changed').length,
      anomalyCount: anomalies.length,
      contentDuplicateGroupCount: contentDuplicateGroups.length,
      pathAliasGroupCount: pathAliasGroups.length,
      sameNameDifferentContentCount: sameNameDifferentContent.length,
      sameSizeDifferentContentCount: sameSizeDifferentContent.length,
      uniquePhysicalBytes,
      referencedLogicalBytes,
      bytesNote: 'uniquePhysicalBytes 按 dev:ino 去重统计工程内唯一本地文件字节；referencedLogicalBytes 按片段引用次数累加，仅作参考。本工具只报告，不删除或合并任何文件。',
      cacheHits,
      hashedCount,
      probedCount,
      truncated,
    },
    files: inventoryFiles,
    ...(externalFiles.length ? { externalCandidates: externalFiles } : {}),
    nonLocalResources,
    unresolvedReferences,
    anomalies,
    deduplication: {
      readOnly: true,
      pathAliasGroups,
      contentDuplicateGroups,
      sameNameDifferentContent,
      sameSizeDifferentContent,
    },
    manifest,
  };
}

// ---------------------------------------------------------------------------
// R3-C: Bounded Read-Only Candidate Search & Relink Planner
// ---------------------------------------------------------------------------

function collectFilesBounded(searchRoots, { maxDepth = 6, maxFiles = 2000, followSymlinks = false, timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const normalizedRoots = [];
  for (const r of searchRoots) {
    if (typeof r !== 'string' || !isAbsolute(r)) {
      throw fail('INVALID_OPTIONS', `searchRoots entry must be an absolute path (got ${JSON.stringify(r)})`);
    }
    const abs = resolve(r);
    if (!existsSync(abs)) {
      throw fail('SEARCH_ROOT_NOT_FOUND', `searchRoots directory does not exist: ${abs}`, { root: abs });
    }
    const st = statSync(abs);
    if (!st.isDirectory()) {
      throw fail('INVALID_OPTIONS', `searchRoots entry is not a directory: ${abs}`, { root: abs });
    }
    normalizedRoots.push(realpathSync(abs));
  }

  const found = [];
  let timedOut = false;
  let truncated = false;
  let skippedSymlinks = 0;
  const visitedDirs = new Set();

  const walk = (dir, depth) => {
    if (Date.now() > deadline) { timedOut = true; return; }
    if (depth > maxDepth) return;
    if (found.length >= maxFiles) { truncated = true; return; }
    let realDir;
    try { realDir = realpathSync(dir); } catch { return; }
    if (!isPathInsideRoots(realDir, normalizedRoots)) return;
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (Date.now() > deadline) { timedOut = true; return; }
      if (found.length >= maxFiles) { truncated = true; return; }
      const full = join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        if (!followSymlinks) { skippedSymlinks += 1; continue; }
        let targetReal;
        try { targetReal = realpathSync(full); } catch { skippedSymlinks += 1; continue; }
        if (!isPathInsideRoots(targetReal, normalizedRoots)) { skippedSymlinks += 1; continue; }
        let targetStat;
        try { targetStat = statSync(targetReal); } catch { continue; }
        if (targetStat.isDirectory()) walk(targetReal, depth + 1);
        else if (targetStat.isFile()) found.push({ path: full, canonicalPath: targetReal, size: targetStat.size, isSymlink: true });
      } else if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        let st;
        try { st = statSync(full); } catch { continue; }
        found.push({ path: full, canonicalPath: realpathSync(full), size: st.size, isSymlink: false });
      }
    }
  };

  for (const r of normalizedRoots) walk(r, 0);
  return { normalizedRoots, found, timedOut, truncated, skippedSymlinks };
}

/**
 * Strictly read-only relink candidate search & plan generator (R3-C).
 * Always returns `dryRun: true`; never mutates drafts or filesystem.
 */
export async function planRelink(inventory, {
  searchRoots,
  targetPath,
  targetAssetRef,
  targetSegIds,
  baselineManifest = null,
  expectedSha256 = null,
  selectedCandidatePath = null,
  maxDepth = 6,
  maxCandidates = 50,
  followSymlinks = false,
  timeoutMs = 15000,
} = {}) {
  if (!Array.isArray(searchRoots) || searchRoots.length === 0) {
    throw fail('INVALID_OPTIONS', 'searchRoots must be a non-empty array of absolute directory paths');
  }
  if (!targetPath && !targetAssetRef && (!Array.isArray(targetSegIds) || !targetSegIds.length)) {
    throw fail('INVALID_OPTIONS', 'planRelink requires at least one of targetPath, targetAssetRef, or targetSegIds');
  }

  // Locate target file record in inventory
  let targetFile = null;
  if (targetAssetRef) {
    targetFile = inventory.files.find((f) => f.assetRefs.includes(targetAssetRef)) || null;
  }
  if (!targetFile && targetPath) {
    const norm = resolve(targetPath);
    targetFile = inventory.files.find((f) => f.canonicalPath === norm || f.originalPaths.includes(targetPath) || f.originalPaths.includes(norm)) || null;
  }
  if (!targetFile && Array.isArray(targetSegIds) && targetSegIds.length) {
    targetFile = inventory.files.find((f) => targetSegIds.some((id) => f.segmentIds.includes(id))) || null;
  }
  if (!targetFile) {
    throw fail('TARGET_MATERIAL_NOT_FOUND', 'Could not locate target local material in draft inventory', { targetPath, targetAssetRef, targetSegIds });
  }

  // Determine affected usages/segments
  const allTargetUsages = inventory.usages.filter((u) => u.fileKey === targetFile.fileKey && u.isDirectMedia);
  let selectedUsages = allTargetUsages;
  if (Array.isArray(targetSegIds) && targetSegIds.length) {
    const wanted = new Set(targetSegIds);
    selectedUsages = allTargetUsages.filter((u) => u.segId && wanted.has(u.segId));
    const missingIds = targetSegIds.filter((id) => !selectedUsages.some((u) => u.segId === id));
    if (missingIds.length) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `targetSegIds not referencing target material: ${missingIds.join(', ')}`, { missingIds });
    }
  }
  if (selectedUsages.length === 0) {
    throw fail('TARGET_SEGMENT_NOT_FOUND', 'No direct media segments reference the target material');
  }

  // Determine baseline fingerprint (sha256 + size)
  const baselineIdx = indexBaselineManifest(baselineManifest);
  const baseRec = baselineIdx.byPath.get(targetFile.canonicalPath)
    || targetFile.originalPaths.map((p) => baselineIdx.byPath.get(p)).find(Boolean)
    || targetFile.assetRefs.map((r) => baselineIdx.byAssetRef.get(r)).find(Boolean)
    || null;
  const baselineSha256 = expectedSha256 || baseRec?.sha256 || null;
  const baselineSize = baseRec?.size ?? null;

  const targetAccess = classifyLocalFileAccess(targetFile.originalPaths[0] || targetFile.canonicalPath);

  // Bounded scan within searchRoots
  const scan = collectFilesBounded(searchRoots, { maxDepth, maxFiles: Math.max(maxCandidates * 20, 500), followSymlinks, timeoutMs });
  const targetName = basename(targetFile.originalPaths[0] || targetFile.canonicalPath);

  const exactMatches = [];
  const rejectedCandidates = [];
  const hintCandidates = [];

  for (const cand of scan.found) {
    if (exactMatches.length + rejectedCandidates.length + hintCandidates.length >= maxCandidates * 4) break;
    // Skip if candidate is literally the existing target path itself
    if (cand.canonicalPath === targetFile.canonicalPath && targetAccess.readable) continue;
    const candName = basename(cand.path);

    if (baselineSha256) {
      // Fast filter: if baselineSize is known and candidate size differs, only record rejected if same name
      if (Number.isInteger(baselineSize) && cand.size !== baselineSize) {
        if (candName === targetName) {
          rejectedCandidates.push({
            path: cand.path,
            canonicalPath: cand.canonicalPath,
            fileName: candName,
            size: cand.size,
            sha256: null,
            reason: 'size_mismatch',
          });
        }
        continue;
      }
      let sha;
      try { sha = await hashFileSha256(cand.canonicalPath); } catch { continue; }
      if (sha === baselineSha256) {
        exactMatches.push({
          path: cand.path,
          canonicalPath: cand.canonicalPath,
          fileName: candName,
          size: cand.size,
          sha256: sha,
          matchBasis: 'exact_sha256',
          renamed: candName !== targetName,
        });
      } else if (candName === targetName || (Number.isInteger(baselineSize) && cand.size === baselineSize)) {
        rejectedCandidates.push({
          path: cand.path,
          canonicalPath: cand.canonicalPath,
          fileName: candName,
          size: cand.size,
          sha256: sha,
          reason: 'sha256_mismatch',
        });
      }
    } else {
      // No baseline fingerprint: list name/size hints only, NEVER mark executable!
      if (candName === targetName || (Number.isInteger(baselineSize) && cand.size === baselineSize)) {
        hintCandidates.push({
          path: cand.path,
          canonicalPath: cand.canonicalPath,
          fileName: candName,
          size: cand.size,
          sha256: null,
          matchBasis: candName === targetName ? 'filename_only_unverified' : 'size_only_unverified',
        });
      }
    }
  }

  // Determine plan status & selected candidate
  let status;
  let selectedCandidate = null;
  const blockReasons = [];

  if (!baselineSha256) {
    status = 'missing_baseline_fingerprint';
    blockReasons.push('Missing baseline SHA-256 fingerprint; cannot verify byte-identical relink candidate');
  } else if (exactMatches.length === 0) {
    status = rejectedCandidates.length > 0 ? 'no_exact_match' : 'no_candidates';
    blockReasons.push('No byte-identical candidate found within searchRoots');
  } else if (exactMatches.length === 1) {
    status = 'ready_single_candidate';
    selectedCandidate = exactMatches[0];
    if (selectedCandidatePath) {
      const selCanon = canonicalizeLocalPath(selectedCandidatePath).canonicalPath;
      if (selCanon !== selectedCandidate.canonicalPath) {
        status = 'selected_candidate_not_in_exact_matches';
        selectedCandidate = null;
        blockReasons.push(`selectedCandidatePath "${selectedCandidatePath}" does not match verified exact candidate`);
      }
    }
  } else {
    // Multiple byte-identical copies
    if (selectedCandidatePath) {
      const selCanon = canonicalizeLocalPath(selectedCandidatePath).canonicalPath;
      const hit = exactMatches.find((m) => m.canonicalPath === selCanon || resolve(m.path) === resolve(selectedCandidatePath));
      if (hit) {
        status = 'ready_selected_candidate';
        selectedCandidate = hit;
      } else {
        status = 'selected_candidate_not_in_exact_matches';
        blockReasons.push(`selectedCandidatePath "${selectedCandidatePath}" is not among verified exact candidates`);
      }
    } else {
      status = 'ambiguous_multiple_candidates';
      blockReasons.push(`Found ${exactMatches.length} byte-identical candidates; caller must explicitly specify selectedCandidatePath`);
    }
  }

  // Validate selectedCandidatePath inside searchRoots if provided
  if (selectedCandidatePath) {
    const selCanonCheck = canonicalizeLocalPath(selectedCandidatePath).canonicalPath;
    if (!isPathInsideRoots(selCanonCheck, scan.normalizedRoots)) {
      selectedCandidate = null;
      status = 'candidate_outside_search_roots';
      blockReasons.push(`selectedCandidatePath "${selectedCandidatePath}" is outside searchRoots`);
    }
  }

  const affectedSegments = selectedUsages.map((u) => ({
    segId: u.segId,
    xmlId: u.xmlId,
    nodeType: u.nodeType,
    container: u.container,
    oldAssetRef: u.assetRef,
    startMs: u.startMs,
    endMs: u.endMs,
    timelineDurationMs: u.timelineDurationMs,
    materialStartMs: u.materialStartMs,
    materialEndMs: u.materialEndMs,
    speed: u.speed,
  }));

  const affectedSegIdSet = new Set(affectedSegments.map((s) => s.segId));
  const untouchedSegmentCount = Math.max(0, (inventory.segmentCounts?.total ?? 0) - affectedSegIdSet.size);

  return {
    dryRun: true,
    projectId: inventory.projectId,
    draftDir: inventory.draftDir,
    timelineId: inventory.timelineId,
    stateHash: inventory.state?.stateHash ?? null,
    status,
    executable: Boolean(selectedCandidate && blockReasons.length === 0 && inventory.state?.verifiable !== false),
    blockReasons,
    target: {
      fileKey: targetFile.fileKey,
      originalPaths: targetFile.originalPaths,
      assetRefs: targetFile.assetRefs,
      normalizedKind: targetFile.normalizedKind,
      currentHealth: targetAccess.status,
      baselineSha256,
      baselineSize,
    },
    affectedSegments,
    affectedSegIds: affectedSegments.map((s) => s.segId).filter(Boolean),
    untouchedSummary: {
      untouchedSegmentCount,
      otherMediaFileCount: Math.max(0, (inventory.summary?.fileCount ?? 0) - 1),
      textCount: inventory.segmentCounts?.text ?? 0,
      subtitleCount: inventory.segmentCounts?.subtitle ?? 0,
    },
    searchScope: {
      searchRoots: scan.normalizedRoots,
      scannedFileCount: scan.found.length,
      timedOut: scan.timedOut,
      truncated: scan.truncated,
      skippedSymlinks: scan.skippedSymlinks,
    },
    candidates: baselineSha256 ? exactMatches.slice(0, maxCandidates) : hintCandidates.slice(0, maxCandidates),
    rejectedCandidates: rejectedCandidates.slice(0, maxCandidates),
    selectedCandidate,
  };
}

/**
 * Span-preserving in-place replacement of `ref="<old>"` -> `ref="<newAssetRef>"`
 * ONLY on the exact specified `targetXmlIds` (<video>, <image>, <audio>, <sound>).
 * Preserves <time>, material_start, duration, speed, volume, <transform>, <text>,
 * <subtitle>, and all sibling nodes byte-for-byte.
 */
export function relinkSegmentsInXml(xml, { targetXmlIds, newAssetRef, expectedOldAssetRefs = null } = {}) {
  if (!Array.isArray(targetXmlIds) || targetXmlIds.length === 0) {
    throw fail('INVALID_OPTIONS', 'targetXmlIds must be a non-empty array');
  }
  if (typeof newAssetRef !== 'string' || !newAssetRef.trim()) {
    throw fail('INVALID_OPTIONS', 'newAssetRef must be a non-empty bound asset_id');
  }
  const doc = parseXmlElementTree(xml);
  const draftEl = doc.children.find((c) => c.tag === 'draft');
  if (!draftEl) throw fail('DRAFT_XML_INVALID', 'Missing <draft> root element');

  const wanted = new Set(targetXmlIds);
  const allowedOld = expectedOldAssetRefs ? new Set(expectedOldAssetRefs) : null;
  const edits = [];
  const matchedIds = new Set();

  for (const container of draftEl.children) {
    if (container.tag !== 'main' && container.tag !== 'multi') continue;
    for (const node of container.children) {
      const id = node.attrs.id;
      if (!id || !wanted.has(id)) continue;
      if (!['video', 'image', 'audio', 'sound'].includes(node.tag)) {
        throw fail('UNSUPPORTED_RELINK_TARGET', `Segment id="${id}" has unsupported node type <${node.tag}> for media relink`, { xmlId: id, nodeType: node.tag });
      }
      const refSpan = node.attrSpans.ref;
      if (!refSpan) {
        throw fail('DRAFT_XML_INVALID', `Segment id="${id}" has no top-level ref attribute`, { xmlId: id });
      }
      if (allowedOld && !allowedOld.has(node.attrs.ref)) {
        throw fail('RELINK_REF_MISMATCH', `Segment id="${id}" currently references "${node.attrs.ref}", not expected old ref`, {
          xmlId: id, actualRef: node.attrs.ref, expectedOldAssetRefs,
        });
      }
      edits.push({
        start: refSpan.valueStart,
        end: refSpan.valueEnd,
        replacement: escapeXmlAttrValue(newAssetRef),
        xmlId: id,
        oldRef: node.attrs.ref,
      });
      matchedIds.add(id);
    }
  }

  for (const id of wanted) {
    if (!matchedIds.has(id)) {
      throw fail('TARGET_SEGMENT_NOT_FOUND', `Segment xmlId="${id}" not found for relink`, { xmlId: id });
    }
  }

  edits.sort((a, b) => b.start - a.start);
  let out = xml;
  for (const e of edits) {
    out = `${out.slice(0, e.start)}${e.replacement}${out.slice(e.end)}`;
  }
  return {
    xml: out,
    updatedCount: edits.length,
    updatedXmlIds: Array.from(matchedIds),
  };
}
