// Pure R3-A material relation analyzer: separates File layer, Project Resource
// layer, and Timeline Usage layer, scans top-level + nested refs, computes
// source intervals & unions, preserves full map diagnostics, and supports
// full-draft-first stable filtering/pagination. Zero external dependencies.

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { BlueprintKitError } from './errors.mjs';
import { parseBlueprintDraft, parseXmlElementTree } from './draft-xml.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

// Known nested reference tags/attributes in JianYing XMLDraft v1/v2.
const KNOWN_NESTED_REF_RULES = [
  { tag: 'transition', attr: 'ref', refKind: 'transition' },
  { tag: 'filter', attr: 'ref', refKind: 'filter' },
  { tag: 'effect', attr: 'ref', refKind: 'effect' },
  { tag: 'template', attr: 'ref', refKind: 'template' },
  { tag: 'canvas', attr: 'ref', refKind: 'image' },
  { tag: 'animation', attr: 'ref', refKind: 'animation' },
  { tag: 'mask', attr: 'ref', refKind: 'mask' },
  { tag: 'mask', attr: 'font_ref', refKind: 'font' },
  { tag: 'matting', attr: 'ref', refKind: 'matting' },
  { tag: 'matting', attr: 'stroke_ref', refKind: 'matting_stroke' },
  { tag: 'matting', attr: 'mask_ref', refKind: 'mask' },
  { tag: 'audio_effect', attr: 'ref', refKind: 'audio_effect' },
  { tag: 'mix_mode', attr: 'ref', refKind: 'mix_mode' },
  { tag: 'speech', attr: 'ref', refKind: 'tone' },
  { tag: 'freeze_source', attr: 'ref', refKind: 'video' },
  { tag: 'face_beauty', attr: 'ref', refKind: 'face_beauty' },
  { tag: 'body_reshape', attr: 'ref', refKind: 'body_reshape' },
  { tag: 'eye_correction', attr: 'ref', refKind: 'eye_correct' },
  { tag: 'smart_relight', attr: 'ref', refKind: 'smart_relight' },
  { tag: 'lut', attr: 'ref', refKind: 'lut' },
  { tag: 'sub', attr: 'font_ref', refKind: 'font' },
];

const KNOWN_SEGMENT_HOST_REF_ATTRS = new Set(['ref', 'font_ref', 'tone_ref']);

const MEDIA_NODE_TYPES = new Set(['video', 'image', 'audio', 'sound']);

/**
 * Read workspace map files (`id_map.json`, `resource_map.json`, `selection_index.txt`)
 * WITHOUT silently discarding errors. Returns both parsed arrays and full diagnostics.
 */
export function readWorkspaceMapsWithDiagnostics(workspaceDir) {
  const readJsonArray = (filename) => {
    const p = `${workspaceDir}/${filename}`;
    if (!existsSync(p)) {
      return { data: [], status: 'missing', error: `${filename} not found`, path: p };
    }
    let raw;
    try {
      raw = readFileSync(p, 'utf8');
    } catch (e) {
      return { data: [], status: 'unreadable', error: e.message, path: p };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return { data: [], status: 'invalid_json', error: e.message, path: p };
    }
    if (!Array.isArray(parsed)) {
      return { data: [], status: 'not_array', error: `${filename} root is not an array`, path: p };
    }
    return { data: parsed, status: 'ok', error: null, path: p };
  };

  const idRes = readJsonArray('id_map.json');
  const resRes = readJsonArray('resource_map.json');
  const selPath = `${workspaceDir}/selection_index.txt`;
  const selectionIndex = existsSync(selPath) ? readFileSync(selPath, 'utf8') : null;

  return {
    idMap: idRes.data,
    resourceMap: resRes.data,
    selectionIndex,
    mapDiagnostics: {
      idMap: { status: idRes.status, error: idRes.error, count: idRes.data.length },
      resourceMap: { status: resRes.status, error: resRes.error, count: resRes.data.length },
    },
  };
}

/** Normalize raw resource_map.type to a canonical kind while preserving rawType. */
export function normalizeResourceKind(rawType) {
  const t = String(rawType || '').toLowerCase();
  if (t === 'video') return 'video';
  if (t === 'image' || t === 'photo') return 'image';
  if (t === 'audio' || t === 'music' || t === 'sound') return 'audio';
  if (t === 'transition') return 'transition';
  if (t === 'filter') return 'filter';
  if (t === 'effect' || t === 'face_effect') return 'effect';
  if (t === 'font') return 'font';
  if (t.includes('template')) return 'template';
  if (t === 'sticker') return 'sticker';
  if (t === 'tone') return 'tone';
  return t || 'unknown';
}

/** Extract explicit media duration in ms ONLY from unit-explicit fields (never guesses). */
export function extractExplicitMediaDurationMs(entry, normalizedKind) {
  if (normalizedKind === 'image') {
    return {
      mediaDurationMs: null,
      durationSource: 'static_image_placeholder_ignored',
      rawPlaceholderDurationUs: Number.isFinite(entry?.metadata?.duration_us) ? entry.metadata.duration_us : null,
    };
  }
  if (Number.isFinite(entry?.metadata?.duration_us) && entry.metadata.duration_us > 0) {
    return { mediaDurationMs: Math.round(entry.metadata.duration_us / 1000), durationSource: 'metadata.duration_us' };
  }
  if (Number.isFinite(entry?.duration_us) && entry.duration_us > 0) {
    return { mediaDurationMs: Math.round(entry.duration_us / 1000), durationSource: 'duration_us' };
  }
  if (Number.isFinite(entry?.metadata?.duration_ms) && entry.metadata.duration_ms > 0) {
    return { mediaDurationMs: Math.round(entry.metadata.duration_ms), durationSource: 'metadata.duration_ms' };
  }
  if (Number.isFinite(entry?.duration_ms) && entry.duration_ms > 0) {
    return { mediaDurationMs: Math.round(entry.duration_ms), durationSource: 'duration_ms' };
  }
  return { mediaDurationMs: null, durationSource: 'unavailable' };
}

/** Infer resource source & verifiable platform resource ID (never fabricates IDs). */
export function extractResourceIdentity(entry) {
  const lyra = typeof entry?.lyra_resource === 'string' ? entry.lyra_resource : null;
  const path = typeof entry?.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
  let source = 'unknown';
  let platformResourceId = null;

  if (typeof entry?.resource_id === 'string' && entry.resource_id.trim()) {
    platformResourceId = entry.resource_id.trim();
  } else if (typeof entry?.metadata?.resource_id === 'string' && entry.metadata.resource_id.trim()) {
    platformResourceId = entry.metadata.resource_id.trim();
  }

  if (lyra?.startsWith('local://') || (!lyra && path)) {
    source = 'local';
  } else if (lyra?.startsWith('vimo://')) {
    source = 'vimo';
    if (!platformResourceId) platformResourceId = lyra.slice('vimo://'.length) || null;
  } else if (lyra?.startsWith('template://')) {
    source = 'template';
    if (!platformResourceId) platformResourceId = lyra.slice('template://'.length) || null;
  } else if (entry?.metadata?.source) {
    source = String(entry.metadata.source);
  }

  return { source, platformResourceId, lyraResource: lyra, path };
}

/** Compute merged sorted interval union for half-open [startMs, endMs] intervals. */
export function computeIntervalUnion(intervals) {
  const valid = intervals
    .filter((iv) => Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs) && iv.endMs > iv.startMs)
    .map((iv) => ({ startMs: iv.startMs, endMs: iv.endMs }))
    .sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs));
  if (!valid.length) return { union: [], totalDurationMs: 0 };
  const merged = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = valid[i];
    if (cur.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, cur.endMs);
    } else {
      merged.push({ ...cur });
    }
  }
  const totalDurationMs = merged.reduce((sum, iv) => sum + (iv.endMs - iv.startMs), 0);
  return { union: merged, totalDurationMs };
}

/** Resolve canonical path for local file key without mutating disk. */
export function canonicalizeLocalPath(rawPath) {
  const normalized = resolve(rawPath);
  let canonicalPath = normalized;
  let isSymlink = false;
  let exists = false;
  try {
    const lst = lstatSync(normalized);
    exists = true;
    isSymlink = lst.isSymbolicLink();
    try {
      canonicalPath = realpathSync(normalized);
    } catch {
      canonicalPath = normalized;
    }
  } catch {
    exists = false;
  }
  return { normalizedPath: normalized, canonicalPath, isSymlink, exists };
}

function scanNodeReferences(segNode, segMeta) {
  const refs = [];
  const unknownRefs = [];

  // 1) Top-level segment attributes
  for (const [attr, val] of Object.entries(segNode.attrs)) {
    if (!val) continue;
    if (KNOWN_SEGMENT_HOST_REF_ATTRS.has(attr)) {
      refs.push({
        assetRef: val,
        fieldPath: `@${attr}`,
        refRole: attr === 'ref' ? segNode.tag : (attr === 'font_ref' ? 'font' : 'tone'),
        isDirectMedia: attr === 'ref' && MEDIA_NODE_TYPES.has(segNode.tag),
        node: segNode,
      });
    } else if (attr.endsWith('_ref')) {
      unknownRefs.push({
        segId: segMeta.segId,
        xmlId: segMeta.xmlId,
        nodeType: segNode.tag,
        fieldPath: `@${attr}`,
        assetRef: val,
        reason: `Unrecognized segment attribute "${attr}"`,
      });
    }
  }

  // 2) Recursive scan of child nodes
  const walk = (parent, prefixPath) => {
    for (const child of parent.children) {
      const childPath = prefixPath ? `${prefixPath}>${child.tag}` : child.tag;
      for (const [attr, val] of Object.entries(child.attrs)) {
        if (!val) continue;
        if (attr !== 'ref' && !attr.endsWith('_ref')) continue;
        const matchedRule = KNOWN_NESTED_REF_RULES.find((r) => r.tag === child.tag && r.attr === attr);
        if (matchedRule) {
          refs.push({
            assetRef: val,
            fieldPath: `${childPath}@${attr}`,
            refRole: matchedRule.refKind,
            isDirectMedia: false,
            node: child,
          });
        } else {
          unknownRefs.push({
            segId: segMeta.segId,
            xmlId: segMeta.xmlId,
            nodeType: segNode.tag,
            fieldPath: `${childPath}@${attr}`,
            assetRef: val,
            reason: `Unrecognized nested reference <${child.tag} ${attr}=...>`,
          });
        }
      }
      if (child.children.length) walk(child, childPath);
    }
  };
  walk(segNode, '');
  return { refs, unknownRefs };
}

/**
 * Build the complete 3-layer material inventory (files, resources, usages) for a draft.
 * Always builds full-draft relations BEFORE any caller filtering or pagination.
 */
export function buildMaterialInventory({
  parsed,
  xml,
  idMap = [],
  resourceMap = [],
  selectionIndex = null,
  draftInfoHash = null,
  canonicalDraftInfoPath = null,
  canonicalSource = null,
  timelineId = null,
  projectId = null,
  draftDir = null,
  sessionRevision = null,
  mapDiagnostics = null,
} = {}) {
  const baseParsed = parsed || parseBlueprintDraft({
    xml,
    idMap,
    resourceMap,
    selectionIndex,
    draftInfoHash,
    canonicalDraftInfoPath,
    canonicalSource,
    timelineId,
    projectId,
    draftDir,
    sessionRevision,
  });

  const incompleteReasons = [];
  const warnings = [];
  const duplicateAssetRefs = [];
  const unresolvedXmlRefs = [];
  const missingSegIds = [];
  const unknownReferences = [];

  if (mapDiagnostics) {
    if (mapDiagnostics.idMap?.status && mapDiagnostics.idMap.status !== 'ok') {
      incompleteReasons.push(`id_map_${mapDiagnostics.idMap.status}`);
      warnings.push({ code: 'ID_MAP_DIAGNOSTIC', status: mapDiagnostics.idMap.status, message: mapDiagnostics.idMap.error });
    }
    if (mapDiagnostics.resourceMap?.status && mapDiagnostics.resourceMap.status !== 'ok') {
      incompleteReasons.push(`resource_map_${mapDiagnostics.resourceMap.status}`);
      warnings.push({ code: 'RESOURCE_MAP_DIAGNOSTIC', status: mapDiagnostics.resourceMap.status, message: mapDiagnostics.resourceMap.error });
    }
  }

  // Index resource_map entries while detecting duplicates / malformed entries.
  const resourceEntries = new Map();
  const rawResourceList = Array.isArray(resourceMap) ? resourceMap : [];
  for (let i = 0; i < rawResourceList.length; i++) {
    const entry = rawResourceList[i];
    if (!entry || typeof entry !== 'object' || typeof entry.asset_id !== 'string' || !entry.asset_id.trim()) {
      incompleteReasons.push('resource_map_invalid_entry');
      warnings.push({ code: 'RESOURCE_MAP_ENTRY_INVALID', index: i, message: `resource_map[${i}] missing valid asset_id` });
      continue;
    }
    const assetRef = entry.asset_id;
    if (resourceEntries.has(assetRef)) {
      duplicateAssetRefs.push({ assetRef, index: i, path: entry.path ?? null });
      incompleteReasons.push(`duplicate_asset_ref:${assetRef}`);
      warnings.push({ code: 'DUPLICATE_ASSET_REF', assetRef, message: `Duplicate asset_id "${assetRef}" in resource_map.json` });
      continue;
    }
    const normalizedKind = normalizeResourceKind(entry.type);
    const identity = extractResourceIdentity(entry);
    const durInfo = extractExplicitMediaDurationMs(entry, normalizedKind);
    resourceEntries.set(assetRef, {
      assetRef,
      rawType: entry.type ?? null,
      normalizedKind,
      source: identity.source,
      path: identity.path,
      lyraResource: identity.lyraResource,
      platformResourceId: identity.platformResourceId,
      title: entry.title ?? null,
      mediaDurationMs: durInfo.mediaDurationMs,
      durationSource: durInfo.durationSource,
      ...(durInfo.rawPlaceholderDurationUs !== undefined && durInfo.rawPlaceholderDurationUs !== null
        ? { rawPlaceholderDurationUs: durInfo.rawPlaceholderDurationUs }
        : {}),
      dimensions: (Number.isFinite(entry?.metadata?.width) && Number.isFinite(entry?.metadata?.height))
        ? { width: Math.round(entry.metadata.width), height: Math.round(entry.metadata.height) }
        : null,
      metadata: entry.metadata ?? null,
      usages: [],
      segmentIds: [],
    });
  }

  // Parse XML element tree to scan ALL top-level and nested refs on every segment.
  const usages = [];
  const segByXmlId = new Map();
  for (const s of baseParsed.segments) {
    if (s.xmlId) segByXmlId.set(s.xmlId, s);
    if (!s.segId) {
      missingSegIds.push({ xmlId: s.xmlId, type: s.type, container: s.container });
    }
  }
  if (missingSegIds.length > 0 && baseParsed.segments.length > 0) {
    incompleteReasons.push('missing_seg_ids');
  }

  if (typeof xml === 'string' && xml.trim()) {
    const doc = parseXmlElementTree(xml);
    const draftEl = doc.children.find((c) => c.tag === 'draft');
    if (draftEl) {
      let orderCounter = 0;
      for (const containerEl of draftEl.children) {
        if (containerEl.tag !== 'main' && containerEl.tag !== 'multi') continue;
        for (const segNode of containerEl.children) {
          const xmlId = segNode.attrs.id ?? null;
          const segMeta = (xmlId && segByXmlId.get(xmlId)) || {
            segId: null,
            xmlId,
            type: segNode.tag,
            container: containerEl.tag,
            startMs: null,
            endMs: null,
            durationMs: null,
            materialStartMs: null,
            speed: null,
          };
          const hasCurveSpeed = segNode.children.some((c) => c.tag === 'speed_curve');
          const isCompound = segNode.tag === 'compound_clip' || segNode.attrs.native_kind === 'compound';
          const { refs, unknownRefs } = scanNodeReferences(segNode, segMeta);
          for (const ur of unknownRefs) {
            unknownReferences.push(ur);
            warnings.push({ code: 'UNKNOWN_REFERENCE_ATTR', ...ur });
          }

          for (const refItem of refs) {
            orderCounter += 1;
            const resEntry = resourceEntries.get(refItem.assetRef) ?? null;
            if (!resEntry) {
              unresolvedXmlRefs.push({
                assetRef: refItem.assetRef,
                segId: segMeta.segId,
                xmlId: segMeta.xmlId,
                nodeType: segNode.tag,
                fieldPath: refItem.fieldPath,
              });
              incompleteReasons.push(`unresolved_xml_ref:${refItem.assetRef}`);
              warnings.push({
                code: 'UNRESOLVED_XML_REF',
                assetRef: refItem.assetRef,
                segId: segMeta.segId,
                xmlId: segMeta.xmlId,
                fieldPath: refItem.fieldPath,
                message: `XML references "${refItem.assetRef}" at ${refItem.fieldPath}, which is missing from resource_map.json`,
              });
            }

            // Compute reliable source interval for video/audio/sound direct usages.
            let materialStartMs = null;
            let materialEndMs = null;
            let speed = segMeta.speed ?? null;
            let sourceIntervalReliable = false;
            let sourceIntervalUnknownReason = null;

            const kind = resEntry?.normalizedKind ?? normalizeResourceKind(refItem.refRole);
            if (refItem.isDirectMedia && kind === 'image') {
              sourceIntervalReliable = true;
              sourceIntervalUnknownReason = null;
            } else if (refItem.isDirectMedia && (kind === 'video' || kind === 'audio')) {
              if (hasCurveSpeed) {
                sourceIntervalUnknownReason = 'curve_speed_non_linear';
              } else if (isCompound) {
                sourceIntervalUnknownReason = 'compound_clip_opaque';
              } else if (segMeta.durationMs === null || segMeta.materialStartMs === null) {
                sourceIntervalUnknownReason = 'missing_time_attributes';
              } else if (speed === null || !Number.isFinite(speed) || speed <= 0) {
                // Do not silently fabricate 1x when speed is missing on non-standard nodes unless video/audio default is explicit
                sourceIntervalUnknownReason = 'missing_explicit_speed';
              } else {
                materialStartMs = segMeta.materialStartMs;
                materialEndMs = Math.round(segMeta.materialStartMs + segMeta.durationMs * speed);
                sourceIntervalReliable = true;
              }
            } else if (refItem.fieldPath === 'transition@ref') {
              const transDur = refItem.node?.attrs?.duration !== undefined ? Number(refItem.node.attrs.duration) : null;
              sourceIntervalReliable = true;
              if (Number.isFinite(transDur)) {
                materialStartMs = 0;
                materialEndMs = transDur;
              }
            }

            const usage = {
              usageOrder: orderCounter,
              segId: segMeta.segId,
              xmlId: segMeta.xmlId,
              nodeType: segNode.tag,
              container: containerEl.tag,
              fieldPath: refItem.fieldPath,
              refRole: refItem.refRole,
              isDirectMedia: refItem.isDirectMedia,
              assetRef: refItem.assetRef,
              resourceKind: kind,
              fileKey: null, // populated below when linked to local file layer
              startMs: segMeta.startMs,
              endMs: segMeta.endMs,
              timelineDurationMs: segMeta.durationMs,
              materialStartMs,
              materialEndMs,
              speed,
              sourceIntervalReliable,
              ...(sourceIntervalUnknownReason ? { sourceIntervalUnknownReason } : {}),
              ...(refItem.fieldPath === 'transition@ref' && refItem.node?.attrs?.duration !== undefined
                ? { transitionDurationMs: Number(refItem.node.attrs.duration) }
                : {}),
            };
            usages.push(usage);
            if (resEntry) {
              resEntry.usages.push(usage);
              if (segMeta.segId && !resEntry.segmentIds.includes(segMeta.segId)) {
                resEntry.segmentIds.push(segMeta.segId);
              }
            }
          }
        }
      }
    }
  }

  // Build File layer: group local resources by canonicalPath so multi-ref bindings
  // to the same file are aggregated at file level while preserving each assetRef.
  const filesByKey = new Map();
  for (const res of resourceEntries.values()) {
    if (res.source !== 'local' || !res.path) continue;
    const pathInfo = canonicalizeLocalPath(res.path);
    const fileKey = pathInfo.canonicalPath;
    let fileRec = filesByKey.get(fileKey);
    if (!fileRec) {
      fileRec = {
        fileKey,
        fileName: basename(res.path),
        canonicalPath: pathInfo.canonicalPath,
        originalPaths: [],
        isLocal: true,
        isSymlink: pathInfo.isSymlink,
        existsQuick: pathInfo.exists,
        normalizedKind: res.normalizedKind,
        rawTypes: [],
        assetRefs: [],
        segmentIds: [],
        usageCount: 0,
        directMediaUsageCount: 0,
        totalTimelineDurationMs: 0,
        sourceIntervals: [],
        sourceIntervalUnion: [],
        sourceUnionDurationMs: 0,
        hasUnreliableSourceIntervals: false,
        mediaDurationMs: res.mediaDurationMs,
        durationSource: res.durationSource,
        dimensions: res.dimensions,
        status: 'unreferenced',
      };
      filesByKey.set(fileKey, fileRec);
    }
    if (!fileRec.originalPaths.includes(res.path)) fileRec.originalPaths.push(res.path);
    if (res.rawType && !fileRec.rawTypes.includes(res.rawType)) fileRec.rawTypes.push(res.rawType);
    if (!fileRec.assetRefs.includes(res.assetRef)) fileRec.assetRefs.push(res.assetRef);
    if (fileRec.mediaDurationMs === null && res.mediaDurationMs !== null) {
      fileRec.mediaDurationMs = res.mediaDurationMs;
      fileRec.durationSource = res.durationSource;
    }
    if (!fileRec.dimensions && res.dimensions) fileRec.dimensions = res.dimensions;

    for (const u of res.usages) {
      u.fileKey = fileKey;
      fileRec.usageCount += 1;
      if (u.isDirectMedia) fileRec.directMediaUsageCount += 1;
      if (u.segId && !fileRec.segmentIds.includes(u.segId)) fileRec.segmentIds.push(u.segId);
      if (Number.isFinite(u.timelineDurationMs)) fileRec.totalTimelineDurationMs += u.timelineDurationMs;
      if (u.isDirectMedia && (fileRec.normalizedKind === 'video' || fileRec.normalizedKind === 'audio')) {
        if (u.sourceIntervalReliable && Number.isFinite(u.materialStartMs) && Number.isFinite(u.materialEndMs)) {
          fileRec.sourceIntervals.push({
            segId: u.segId,
            xmlId: u.xmlId,
            startMs: u.materialStartMs,
            endMs: u.materialEndMs,
            timelineStartMs: u.startMs,
            timelineEndMs: u.endMs,
            speed: u.speed,
          });
        } else {
          fileRec.hasUnreliableSourceIntervals = true;
        }
      }
    }
  }

  for (const fileRec of filesByKey.values()) {
    fileRec.status = fileRec.usageCount > 0 ? 'referenced' : 'unreferenced';
    if (fileRec.sourceIntervals.length) {
      const merged = computeIntervalUnion(fileRec.sourceIntervals);
      fileRec.sourceIntervalUnion = merged.union;
      fileRec.sourceUnionDurationMs = merged.totalDurationMs;
    }
  }

  // Stable deterministic ordering across all three layers.
  const files = Array.from(filesByKey.values()).sort((a, b) => a.canonicalPath.localeCompare(b.canonicalPath));
  const resources = Array.from(resourceEntries.values())
    .map((r) => ({
      assetRef: r.assetRef,
      rawType: r.rawType,
      normalizedKind: r.normalizedKind,
      source: r.source,
      path: r.path,
      lyraResource: r.lyraResource,
      platformResourceId: r.platformResourceId,
      title: r.title,
      mediaDurationMs: r.mediaDurationMs,
      durationSource: r.durationSource,
      ...(r.rawPlaceholderDurationUs !== undefined ? { rawPlaceholderDurationUs: r.rawPlaceholderDurationUs } : {}),
      dimensions: r.dimensions,
      usageCount: r.usages.length,
      status: r.usages.length > 0 ? 'referenced' : 'unreferenced',
      statusNote: r.usages.length > 0 ? 'referenced_in_timeline' : '未发现引用（不代表可安全删除）',
      segmentIds: r.segmentIds,
    }))
    .sort((a, b) => a.assetRef.localeCompare(b.assetRef));

  usages.sort((a, b) => ((a.startMs ?? Infinity) - (b.startMs ?? Infinity))
    || String(a.segId ?? a.xmlId ?? '').localeCompare(String(b.segId ?? b.xmlId ?? ''))
    || a.fieldPath.localeCompare(b.fieldPath));

  const directMediaUsageCount = usages.filter((u) => u.isDirectMedia).length;
  const nestedUsageCount = usages.filter((u) => !u.isDirectMedia).length;
  const uniqueIncomplete = Array.from(new Set(incompleteReasons));

  return {
    projectId: baseParsed.projectId,
    draftDir: baseParsed.draftDir,
    timelineId: baseParsed.timelineId,
    canvas: baseParsed.canvas,
    timing: baseParsed.timing,
    state: baseParsed.state,
    segmentCounts: baseParsed.counts,
    summary: {
      fileCount: files.length,
      referencedFileCount: files.filter((f) => f.status === 'referenced').length,
      unreferencedFileCount: files.filter((f) => f.status === 'unreferenced').length,
      resourceCount: resources.length,
      localResourceCount: resources.filter((r) => r.source === 'local').length,
      platformResourceCount: resources.filter((r) => r.source !== 'local').length,
      usageCount: usages.length,
      directMediaUsageCount,
      nestedUsageCount,
      complete: uniqueIncomplete.length === 0,
      incompleteReasons: uniqueIncomplete,
    },
    files,
    resources,
    usages,
    diagnostics: {
      mapDiagnostics: mapDiagnostics ?? null,
      duplicateAssetRefs,
      unresolvedXmlRefs,
      missingSegIds,
      unknownReferences,
      warnings,
    },
  };
}

/**
 * Filter & paginate an already-built full-draft material inventory.
 * Never recomputes unused status from a partial slice; warns if expectedStateHash is stale.
 */
export function filterMaterialInventory(inventory, {
  view = 'all',
  kind,
  status,
  filePath,
  assetRef,
  segId,
  offset = 0,
  limit,
  expectedStateHash,
} = {}) {
  if (!['all', 'files', 'resources', 'usages'].includes(view)) {
    throw fail('INVALID_OPTIONS', `view must be one of all, files, resources, usages (got ${view})`);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw fail('INVALID_OPTIONS', 'offset must be a non-negative integer');
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
    throw fail('INVALID_OPTIONS', 'limit must be an integer between 1 and 500');
  }

  const canonicalQueryPath = filePath ? canonicalizeLocalPath(filePath).canonicalPath : null;
  const staleStateWarning = Boolean(
    expectedStateHash
    && inventory.state?.stateHash
    && expectedStateHash !== inventory.state.stateHash,
  );

  let files = inventory.files;
  let resources = inventory.resources;
  let usages = inventory.usages;

  if (kind) {
    files = files.filter((f) => f.normalizedKind === kind);
    resources = resources.filter((r) => r.normalizedKind === kind);
    usages = usages.filter((u) => u.resourceKind === kind);
  }
  if (status) {
    files = files.filter((f) => f.status === status);
    resources = resources.filter((r) => r.status === status);
  }
  if (canonicalQueryPath) {
    files = files.filter((f) => f.canonicalPath === canonicalQueryPath || f.originalPaths.includes(filePath));
    const matchedRefs = new Set(files.flatMap((f) => f.assetRefs));
    resources = resources.filter((r) => matchedRefs.has(r.assetRef) || r.path === filePath);
    usages = usages.filter((u) => u.fileKey === canonicalQueryPath || matchedRefs.has(u.assetRef));
  }
  if (assetRef) {
    resources = resources.filter((r) => r.assetRef === assetRef);
    files = files.filter((f) => f.assetRefs.includes(assetRef));
    usages = usages.filter((u) => u.assetRef === assetRef);
  }
  if (segId) {
    usages = usages.filter((u) => u.segId === segId);
    const matchedRefs = new Set(usages.map((u) => u.assetRef));
    resources = resources.filter((r) => matchedRefs.has(r.assetRef));
    files = files.filter((f) => f.segmentIds.includes(segId));
  }

  const paginate = (arr) => {
    const totalMatched = arr.length;
    const sliced = limit !== undefined ? arr.slice(offset, offset + limit) : arr.slice(offset);
    const nextOffset = offset + sliced.length < totalMatched ? offset + sliced.length : null;
    return {
      items: sliced,
      pagination: {
        totalMatched,
        offset,
        limit: limit ?? null,
        returnedCount: sliced.length,
        nextOffset,
        hasMore: nextOffset !== null,
        stateHash: inventory.state?.stateHash ?? null,
      },
    };
  };

  const out = {
    projectId: inventory.projectId,
    draftDir: inventory.draftDir,
    timelineId: inventory.timelineId,
    canvas: inventory.canvas,
    timing: inventory.timing,
    state: inventory.state,
    segmentCounts: inventory.segmentCounts,
    summary: inventory.summary,
    diagnostics: inventory.diagnostics,
    ...(staleStateWarning ? {
      staleStateWarning: {
        code: 'DRAFT_STATE_CHANGED_ACROSS_PAGES',
        expectedStateHash,
        actualStateHash: inventory.state?.stateHash ?? null,
      },
    } : {}),
  };

  if (view === 'files') {
    const p = paginate(files);
    out.files = p.items;
    out.pagination = p.pagination;
  } else if (view === 'resources') {
    const p = paginate(resources);
    out.resources = p.items;
    out.pagination = p.pagination;
  } else if (view === 'usages') {
    const p = paginate(usages);
    out.usages = p.items;
    out.pagination = p.pagination;
  } else {
    const pFiles = paginate(files);
    const pResources = paginate(resources);
    const pUsages = paginate(usages);
    out.files = pFiles.items;
    out.resources = pResources.items;
    out.usages = pUsages.items;
    out.pagination = {
      files: pFiles.pagination,
      resources: pResources.pagination,
      usages: pUsages.pagination,
      stateHash: inventory.state?.stateHash ?? null,
    };
  }
  return out;
}
