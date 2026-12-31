// Public entry point for `jianying-blueprint-kit`.
export {
  BlueprintKit,
  LocalLyraExecutor,
  workspaceDirForRef,
  summarizeXml,
  xmlContainsText,
  xmlHasRef,
  extractJsonObject,
  parseAttrs,
  decodeXmlEntities,
  TEXT_LAYOUT_ERR_CODE,
  MISSING_MAIN_TRACK_ERR_CODE,
} from './blueprint-kit.mjs';
export { NativeBridgeClient } from './native-bridge.mjs';
export {
  DraftRuntimeClient,
  VideoEditorGateway,
  initBlueprintWorkspace,
  resolveCanonicalDraftInfoPaths,
  buildOverlayImageXml,
  buildAudioXml,
  buildAbsoluteTextXml,
} from './draft-runtime.mjs';
export {
  parseBlueprintDraft,
  resolvePlainTextTarget,
  updatePlainTextInXml,
  diffDraftSegments,
  filterDraftInspection,
  extractSelectionManifest,
  escapeXmlAttrValue,
  parseXmlElementTree,
} from './draft-xml.mjs';
export {
  parseSrt,
  serializeSrt,
  formatSrtTimestamp,
  normalizeSubtitleCues,
} from './subtitle-srt.mjs';
export {
  ALLOWED_SUBTITLE_STYLE_KEYS,
  DEFAULT_SUBTITLE_STYLE,
  validateSubtitleStyle,
  buildSubtitleXml,
  resolveSubtitleTarget,
  updateSubtitleInXml,
  deleteSubtitlesInXml,
  appendSubtitlesInXml,
  planSubtitleOperations,
} from './subtitle-xml.mjs';
export {
  readWorkspaceMapsWithDiagnostics,
  normalizeResourceKind,
  extractExplicitMediaDurationMs,
  extractResourceIdentity,
  computeIntervalUnion,
  canonicalizeLocalPath,
  buildMaterialInventory,
  filterMaterialInventory,
} from './material-inventory.mjs';
export {
  hashFileSha256,
  probeMediaFile,
  classifyLocalFileAccess,
  auditMaterials as auditMaterialInventory,
  planRelink as planMaterialRelink,
  relinkSegmentsInXml,
} from './material-audit.mjs';
export {
  NATIVE_RESOURCE_TYPES,
  redactSignedUrl,
  extractPlatformIdFromLyraResource,
  validatePlatformResourceId,
  sanitizeCatalogMetadata,
  sanitizeNativeErrorDetails,
  classifyTitleMatch,
  sanitizeNativeResourceItem,
  validateNativeSearchArgs,
  parseNativeSearchResult,
  verifyExactBoundResource,
} from './native-catalog.mjs';
export {
  extractTransitionFromNode,
  buildCutpointsAndTransitions,
  formatTransitionDurationMs,
  applyTransitionXmlMutations,
  diffDraftTransitions,
} from './transition-xml.mjs';
export {
  TRANSITION_OPERATION_TYPES,
  planTransitionOperations,
  resolveRequestExpectedStateHash,
} from './transition-plan.mjs';
export {
  ADJUST_SIGNED_FIELDS,
  ADJUST_UNSIGNED_FIELDS,
  ALL_ADJUST_FIELDS,
  HSL_COLORS,
  ADJUST_FIELD_RANGES,
  validateAdjustPatch,
  validateAdjustFieldList,
  extractAdjustFromNode,
  applyAdjustXmlMutations,
  diffDraftAdjustments,
} from './color-adjustment.mjs';
export {
  validateSliderParamsAgainstMetadata,
  convertSliderParamsToPanel,
  extractLocalFiltersFromNode,
  extractLocalEffectsFromNode,
  extractStandaloneVisualNodes,
  applyVisualEffectXmlMutations,
  diffDraftVisualEffects,
} from './visual-effects.mjs';
export {
  VISUAL_OPERATION_TYPES,
  planVisualOperations,
} from './visual-plan.mjs';
export {
  inspectDraft,
  inspectDraftDirect,
  preflightDraftOperations,
  exportSubtitlesSrt,
  listMaterials,
  auditMaterials,
  planRelink,
  relinkMaterial,
  searchNativeResources,
  bindNativeResource,
  inspectDraftTimelines,
  planArchive,
  createArchive,
  verifyArchive,
  planRestore,
  restoreArchiveWorkflow as restoreArchive,
  compareArchive,
  editDraftDirect,
  runDirectEditTask,
  runDirectEditAndExport,
  runDirectCreateEditAndExport,
  validateOperations,
  normalizeExportOptions,
  resolveDraftDirectory,
  defaultDraftsRoot,
  DEFAULT_DRAFTS_ROOT,
  MAX_OPERATIONS,
} from './external-workflow.mjs';
export { BlueprintKitError } from './errors.mjs';
