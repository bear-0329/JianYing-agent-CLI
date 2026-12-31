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
      out[k] = v.map((item) => (item && typeof item === 'object' ? sanitizeCatalogMetadata(item) : item));
    } else if (v && typeof v === 'object') {
      out[k] = sanitizeCatalogMetadata(v);
    } else {
      out[k] = v;
    }
  }
  return out;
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
    : (lyraResource?.startsWith('vimo://') ? lyraResource.slice('vimo://'.length) : null);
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
  return {
    source,
    type,
    title,
    platformResourceId,
    lyraResource,
    workspaceAssetRef: workspaceBound ? (raw?.asset_id ?? null) : null,
    ephemeralSearchRef: !workspaceBound ? (raw?.asset_id ?? null) : null,
    sliderParams,
    categoryIds: Array.isArray(raw?.metadata?.category_ids) ? raw.metadata.category_ids : [],
    effectType: raw?.metadata?.effect_type ?? null,
    matchQuality,
    availabilityStatus: platformResourceId ? 'available' : 'unknown',
    coverUrlRedacted: raw?.cover_url ? redactSignedUrl(raw.cover_url) : null,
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
