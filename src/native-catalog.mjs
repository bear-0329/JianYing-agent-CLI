// R3-D Native JianYing resource catalog sanitizer, matcher, and response parser.
// Strictly strips signed URLs / credentials, separates platform resource_id from
// workspace assetRef and timeline segId, and detects fallback recommendations.

import { BlueprintKitError } from './errors.mjs';

function fail(code, message, extra = {}) {
  return new BlueprintKitError(code, message, extra);
}

export const NATIVE_RESOURCE_TYPES = Object.freeze([
  'transition',
  'filter',
  'effect',
  'font',
  'music',
  'sound',
  'audio_effect',
  'voice_change',
  'face_effect',
  'sticker',
  'text_template',
  'subtitle_template',
  'text_effect',
  'text_glow',
  'anim_video',
  'anim_text',
  'anim_sticker',
  'face_beauty',
  'tone',
  'color_card',
  'curve_speed',
]);

/** Strip query strings / signatures from URLs so signed URLs are NEVER emitted. */
export function redactSignedUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  const qIdx = url.indexOf('?');
  return qIdx >= 0 ? `${url.slice(0, qIdx)}?[redacted]` : url;
}

/** Redact any embedded signed URLs/tokens inside arbitrary strings. */
function redactStringSecrets(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactSignedUrl(match));
}

/** Extract the platform resource ID from a `vimo://<id>` URI, or null. */
export function extractPlatformIdFromLyraResource(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('vimo://')) return null;
  const rest = uri.slice('vimo://'.length).trim();
  return rest.length > 0 ? rest : null;
}

/**
 * Validate a platform resource ID strictly as a non-empty string.
 * Explicitly rejects numbers to prevent IEEE-754 precision loss on 19-digit IDs.
 */
export function validatePlatformResourceId(value, label = 'resourceId') {
  if (typeof value === 'number') {
    throw fail('INVALID_OPTIONS', `${label} must be a string (not number) to preserve 19-digit platform ID precision`);
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw fail('INVALID_OPTIONS', `${label} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (/\s/.test(trimmed) || trimmed.includes('://')) {
    throw fail('INVALID_OPTIONS', `${label} must be a bare platform resource_id string without whitespace or URI scheme`);
  }
  return trimmed;
}

/** Deep-sanitize an object by redacting any cover_url/url fields with query signatures. */
export function sanitizeCatalogMetadata(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (/url$/i.test(k) || /token|secret|signature|auth|cookie/i.test(k)) {
      if (typeof v === 'string' && /^https?:\/\//i.test(v)) {
        out[k] = redactSignedUrl(v);
      } else {
        out[k] = '[redacted]';
      }
      continue;
    }
    if (Array.isArray(v)) {
      out[k] = v.map((item) => {
        if (item && typeof item === 'object') return sanitizeCatalogMetadata(item);
        return typeof item === 'string' ? redactStringSecrets(item) : item;
      });
    } else if (v && typeof v === 'object') {
      out[k] = sanitizeCatalogMetadata(v);
    } else if (typeof v === 'string') {
      out[k] = redactStringSecrets(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** Produce a compact, secret-free error summary for native catalog failures. */
export function sanitizeNativeErrorDetails(rawResult) {
  const errCode = rawResult?.envelope?.err_code ?? null;
  const errMsgRaw = rawResult?.envelope?.err_msg ?? rawResult?.error ?? null;
  const r = rawResult?.envelope?.result ?? null;
  const assetList = Array.isArray(r?.resolved_assets) && r.resolved_assets.length
    ? r.resolved_assets
    : (Array.isArray(r?.assets) ? r.assets : []);
  return {
    ok: Boolean(rawResult?.ok),
    errCode,
    errMsg: typeof errMsgRaw === 'string' ? redactStringSecrets(errMsgRaw) : null,
    returnedCount: assetList.length,
    returnedSummary: assetList.slice(0, 5).map((a) => ({
      type: a?.type ?? null,
      title: a?.title ?? a?.name ?? null,
      resourceId: typeof a?.resource_id === 'string' ? a.resource_id.trim() : null,
    })),
  };
}

export function classifyTitleMatch(title, keyword) {
  const t = String(title || '').trim().toLowerCase();
  const q = String(keyword || '').trim().toLowerCase();
  if (!q) return 'unfiltered';
  if (t === q) return 'exact_title';
  if (t.includes(q) || q.includes(t)) return 'substring_title';
  // Check token overlap for multi-word queries
  const tokens = q.split(/[\s,，、_-]+/).filter((x) => x.length >= 2);
  if (tokens.length && tokens.some((tok) => t.includes(tok))) return 'partial_token';
  return 'no_keyword_hit';
}

export function sanitizeNativeResourceItem(raw, { keyword = '', workspaceBound = false } = {}) {
  const title = raw?.title ?? raw?.name ?? null;
  const type = raw?.type ?? null;
  const lyraResource = typeof raw?.lyra_resource === 'string' ? raw.lyra_resource : null;
  const platformResourceId = (typeof raw?.resource_id === 'string' && raw.resource_id.trim())
    ? raw.resource_id.trim()
    : extractPlatformIdFromLyraResource(lyraResource);
  const source = raw?.metadata?.source ?? (lyraResource?.startsWith('vimo://') ? 'vimo' : (lyraResource?.startsWith('template://') ? 'template' : 'unknown'));
  const sliderParams = Array.isArray(raw?.metadata?.slider_params)
    ? raw.metadata.slider_params.map((sp) => ({
      key: sp.key,
      default: sp.default ?? null,
      description: sp.desc ?? sp.description ?? null,
      valueRange: sp.value_range ?? null,
      engineValueRange: sp.engine_value_range ?? null,
    }))
    : [];
  const matchQuality = classifyTitleMatch(title, keyword);
  const hasWorkspaceRef = workspaceBound && typeof raw?.asset_id === 'string' && raw.asset_id.trim().length > 0;
  return {
    source,
    type,
    title,
    platformResourceId,
    lyraResource,
    workspaceAssetRef: hasWorkspaceRef ? raw.asset_id.trim() : null,
    ephemeralSearchRef: !workspaceBound ? (raw?.asset_id ?? null) : null,
    sliderParams,
    categoryIds: Array.isArray(raw?.metadata?.category_ids) ? raw.metadata.category_ids : [],
    effectType: raw?.metadata?.effect_type ?? null,
    matchQuality,
    bindingStatus: hasWorkspaceRef ? 'bound_in_workspace' : 'not_bound',
    verificationStage: hasWorkspaceRef ? 'bound_in_workspace' : 'searched_only',
    // Never mark a resource 'available' from platformResourceId presence alone.
    // Actual mount/UI/render availability must be proven separately.
    availabilityStatus: 'unknown',
    coverUrlRedacted: raw?.cover_url ? redactSignedUrl(raw.cover_url) : null,
  };
}

/**
 * Strictly verify an exact native resource binding result against both the
 * native command envelope and the target workspace's `resource_map.json`.
 * Never falls back to `assets[0]` or any alternative candidate.
 */
export function verifyExactBoundResource({ rawResult, expectedType, expectedResourceId, resourceMap, keyword = '' } = {}) {
  const id = validatePlatformResourceId(expectedResourceId, 'resourceId');
  if (typeof expectedType !== 'string' || !NATIVE_RESOURCE_TYPES.includes(expectedType)) {
    throw fail('INVALID_OPTIONS', `type must be one of ${NATIVE_RESOURCE_TYPES.join(', ')}`);
  }

  if (!rawResult?.ok || rawResult?.envelope?.err_code !== 0) {
    const details = sanitizeNativeErrorDetails(rawResult);
    throw fail('NATIVE_RESOURCE_BIND_FAILED', `Exact bind for ${expectedType}:${id} failed (err_code=${details.errCode}): ${details.errMsg || 'native command failed'}`, {
      resourceId: id,
      type: expectedType,
      details,
    });
  }

  const r = rawResult?.envelope?.result ?? {};
  const assets = Array.isArray(r.resolved_assets) && r.resolved_assets.length
    ? r.resolved_assets
    : (Array.isArray(r.assets) ? r.assets : (Array.isArray(r.search_results?.[0]?.assets) ? r.search_results[0].assets : []));

  if (assets.length === 0) {
    throw fail('NATIVE_RESOURCE_NOT_FOUND', `Exact bind for ${expectedType}:${id} returned no matching assets`, {
      resourceId: id,
      type: expectedType,
      returnedCount: 0,
    });
  }

  const idMatches = [];
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    const rawId = typeof asset.resource_id === 'string' && asset.resource_id.trim() ? asset.resource_id.trim() : null;
    const uriId = extractPlatformIdFromLyraResource(asset.lyra_resource);
    if (rawId && uriId && rawId !== uriId) {
      if (rawId === id || uriId === id) {
        throw fail('NATIVE_RESOURCE_CONFLICT', `Bound candidate for ${expectedType}:${id} has conflicting resource_id (${rawId}) and lyra_resource (${asset.lyra_resource})`, {
          resourceId: id,
          type: expectedType,
          candidateResourceId: rawId,
          candidateLyraResource: asset.lyra_resource,
        });
      }
      continue;
    }
    if (rawId === id || uriId === id) {
      idMatches.push(asset);
    }
  }

  if (idMatches.length === 0) {
    const details = sanitizeNativeErrorDetails(rawResult);
    throw fail('NATIVE_RESOURCE_NOT_FOUND', `Exact bind for ${expectedType}:${id} did not return requested resource_id (returned ${assets.length} non-matching candidate(s))`, {
      resourceId: id,
      type: expectedType,
      details,
    });
  }

  const typeMatches = idMatches.filter((a) => a.type === expectedType);
  if (typeMatches.length === 0) {
    throw fail('NATIVE_RESOURCE_TYPE_MISMATCH', `Resource ${id} matched, but type mismatch: expected "${expectedType}", got "${idMatches[0].type ?? 'unknown'}"`, {
      resourceId: id,
      expectedType,
      actualType: idMatches[0].type ?? null,
    });
  }

  for (const candidate of typeMatches) {
    if (typeof candidate.asset_id !== 'string' || !candidate.asset_id.trim()) {
      throw fail('NATIVE_RESOURCE_BIND_INVALID', `Matched resource ${expectedType}:${id} has empty or missing workspace asset_id`, {
        resourceId: id,
        type: expectedType,
      });
    }
  }

  if (typeMatches.length > 1) {
    const distinctAssetIds = [...new Set(typeMatches.map((a) => a.asset_id.trim()))];
    throw fail('NATIVE_RESOURCE_AMBIGUOUS', `Exact bind for ${expectedType}:${id} returned ${typeMatches.length} ambiguous matching entries`, {
      resourceId: id,
      type: expectedType,
      matchCount: typeMatches.length,
      assetIds: distinctAssetIds,
    });
  }

  const matched = typeMatches[0];
  const boundAssetId = matched.asset_id.trim();

  if (!Array.isArray(resourceMap)) {
    throw fail('NATIVE_RESOURCE_MAP_MISMATCH', `Target workspace resource_map.json is missing or unreadable after binding ${expectedType}:${id}`, {
      resourceId: id,
      type: expectedType,
      workspaceAssetRef: boundAssetId,
    });
  }

  const mapEntries = resourceMap.filter((e) => e && typeof e === 'object' && e.asset_id === boundAssetId);
  if (mapEntries.length !== 1) {
    throw fail('NATIVE_RESOURCE_MAP_MISMATCH', `Expected exactly 1 resource_map.json entry for asset_id "${boundAssetId}", found ${mapEntries.length}`, {
      resourceId: id,
      type: expectedType,
      workspaceAssetRef: boundAssetId,
      foundCount: mapEntries.length,
    });
  }

  const mapEntry = mapEntries[0];
  const mapRawId = typeof mapEntry.resource_id === 'string' && mapEntry.resource_id.trim() ? mapEntry.resource_id.trim() : null;
  const mapUriId = extractPlatformIdFromLyraResource(mapEntry.lyra_resource);
  if (mapEntry.type !== expectedType) {
    throw fail('NATIVE_RESOURCE_MAP_MISMATCH', `resource_map.json type mismatch for "${boundAssetId}": expected "${expectedType}", got "${mapEntry.type ?? 'unknown'}"`, {
      resourceId: id,
      type: expectedType,
      workspaceAssetRef: boundAssetId,
      mapType: mapEntry.type ?? null,
    });
  }
  if (mapRawId && mapUriId && mapRawId !== mapUriId) {
    throw fail('NATIVE_RESOURCE_MAP_MISMATCH', `resource_map.json entry "${boundAssetId}" has conflicting resource_id (${mapRawId}) and lyra_resource (${mapEntry.lyra_resource})`, {
      resourceId: id,
      type: expectedType,
      workspaceAssetRef: boundAssetId,
    });
  }
  if (mapRawId !== id && mapUriId !== id) {
    throw fail('NATIVE_RESOURCE_MAP_MISMATCH', `resource_map.json entry "${boundAssetId}" does not match requested platform resource_id "${id}"`, {
      resourceId: id,
      type: expectedType,
      workspaceAssetRef: boundAssetId,
      mapResourceId: mapRawId,
    });
  }

  const sanitized = sanitizeNativeResourceItem(matched, { keyword, workspaceBound: true });
  return {
    ...sanitized,
    workspaceAssetRef: boundAssetId,
    platformResourceId: id,
    bindingStatus: 'bound_in_workspace',
    verificationStage: 'bound_in_workspace',
    availabilityStatus: 'unknown',
    resourceMapVerified: true,
  };
}

/** Validate native resource search arguments. */
export function validateNativeSearchArgs({ type, keyword, limit = 5 } = {}) {
  if (typeof type !== 'string' || !NATIVE_RESOURCE_TYPES.includes(type)) {
    throw fail('INVALID_OPTIONS', `type must be one of ${NATIVE_RESOURCE_TYPES.join(', ')} (got ${JSON.stringify(type)})`);
  }
  if (typeof keyword !== 'string' || !keyword.trim()) {
    throw fail('INVALID_OPTIONS', 'keyword must be a non-empty string');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw fail('INVALID_OPTIONS', 'limit must be an integer between 1 and 20');
  }
  return { type, keyword: keyword.trim(), limit };
}

/**
 * Parse and sanitize `draft blueprint resource --search` output.
 * Distinguishes exact/substring hits from platform fallback recommendations when
 * zero returned candidates match the requested keyword.
 */
export function parseNativeSearchResult(rawResult, { type, keyword, limit, workspaceBound = false } = {}) {
  const r = rawResult?.envelope?.result ?? rawResult?.result ?? rawResult ?? {};
  // Prefer search_results[0].assets (strictly scoped to this query), falling back to items/assets.
  let rawAssets = [];
  if (Array.isArray(r.search_results) && r.search_results[0] && Array.isArray(r.search_results[0].assets)) {
    rawAssets = r.search_results[0].assets;
  } else if (Array.isArray(r.resolved_assets) && r.resolved_assets.length) {
    rawAssets = r.resolved_assets;
  } else if (Array.isArray(r.assets) && r.assets.length) {
    rawAssets = r.assets;
  } else if (Array.isArray(r.items) && r.items.length) {
    rawAssets = r.items;
  }

  const candidates = rawAssets.slice(0, limit).map((item) => sanitizeNativeResourceItem(item, { keyword, workspaceBound }));
  const exactMatches = candidates.filter((c) => c.matchQuality === 'exact_title');
  const keywordHits = candidates.filter((c) => c.matchQuality !== 'no_keyword_hit');

  let queryStatus = 'ok';
  if (candidates.length === 0) {
    queryStatus = 'no_results';
  } else if (keywordHits.length === 0) {
    queryStatus = 'fallback_suspected';
  }

  return {
    type,
    keyword,
    limit,
    workspaceBound: Boolean(workspaceBound),
    persistedToWorkspace: Boolean(r.persisted),
    mode: r.mode ?? null,
    queryStatus,
    exactMatchCount: exactMatches.length,
    keywordHitCount: keywordHits.length,
    returnedCount: candidates.length,
    fallbackSuspected: queryStatus === 'fallback_suspected',
    ...(queryStatus === 'fallback_suspected' ? {
      note: '剪映原生搜索对无匹配词会返回平台推荐兜底列表，本次返回的候选标题均不含查询关键词，请勿直接当作精确命中。',
    } : {}),
    candidates,
    performanceMs: r.performance?.total_ms ?? null,
  };
}
