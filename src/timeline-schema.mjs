import { readFileSync, statSync } from 'node:fs';
import { BlueprintKitError } from './errors.mjs';

const file = { type: 'string', pattern: '^/', description: '本机文件绝对路径' };
const id = { type: 'string', pattern: '^[A-Za-z0-9_-]+$', maxLength: 128 };
const resourceId = {
  type: 'string',
  pattern: '^[0-9]{1,32}$',
  description: '从 jianying_search_assets 取得的 resourceId，必须用字符串传递',
};
const ms = { type: 'integer', minimum: 0, maximum: 2147483647 };
const lengthMs = { ...ms, minimum: 1 };
const index = { type: 'integer', minimum: 0 };
const number = { type: 'number' };
const positive = { ...number, exclusiveMinimum: 0 };
const volume = { ...number, minimum: 0, maximum: 1000, description: '百分比，100 是原音量' };
const voice = {
  voiceId: resourceId,
  speed: { ...positive, description: '剪映的朗读语速倍率，默认 1' },
};
const object = (properties, required, description) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
  description,
});
const operation = (type, properties, required, description) =>
  object({ type: { type: 'string', const: type }, ...properties }, ['type', ...required], description);
const frame = object(
  {
    timeMs: ms,
    x: number,
    y: number,
    scale: positive,
    rotation: number,
    alpha: { ...number, minimum: 0, maximum: 1 },
    volume,
  },
  ['timeMs'],
  '相对片段起点的毫秒。位置坐标以画布中心为原点，右、上为正。音量与画面属性需分开。'
);

const pixels = { type: 'integer', minimum: 1, maximum: 16384 };
export const timelineSchemas = [
  operation('set_canvas', { width: pixels, height: pixels }, ['width', 'height'], '设置草稿画布宽高，单位为像素。'),
  operation(
    'add_audio',
    { path: file, startMs: ms, materialStartMs: ms, durationMs: lengthMs, volume, fadeInMs: ms, fadeOutMs: ms },
    ['path'],
    '新增独立音频片段，默认从源入点播到末尾。'
  ),
  operation(
    'add_keyframes',
    {
      target: { type: 'string', enum: ['main', 'image', 'text', 'subtitle', 'audio'] },
      index,
      frames: { type: 'array', minItems: 1, items: frame },
    },
    ['target', 'index', 'frames'],
    '按 jianying_inspect_timeline 的分组和零基序号，为无关键帧的片段新增一组关键帧。'
  ),
  operation(
    'add_transition',
    { afterIndex: index, transitionId: resourceId, durationMs: lengthMs },
    ['afterIndex', 'transitionId', 'durationMs'],
    '在主轨第 afterIndex 段与下一段之间添加转场，0 表示首个切点。'
  ),
  operation(
    'add_srt',
    { path: file, ...voice, size: positive, y: number, color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' } },
    ['path'],
    '导入 UTF-8 SRT。传 voiceId 才调用剪映文本朗读，字幕正文可能联网处理。'
  ),
  operation(
    'speak_subtitles',
    { ...voice, segmentIds: { type: 'array', minItems: 1, uniqueItems: true, items: id } },
    ['voiceId'],
    '用剪映自带音色朗读已有字幕。省略 segmentIds 时只读未配音的 subtitle。显式 ID 也可选 text。正文可能联网处理。'
  ),
];
export const searchSchema = object(
  {
    projectId: { type: 'string', minLength: 1 },
    type: { type: 'string', enum: ['tone', 'transition'] },
    keyword: { type: 'string', minLength: 1, maxLength: 100 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  },
  ['projectId', 'type', 'keyword'],
  '在指定已关闭的草稿会话中搜索剪映音色或转场，不修改时间线。'
);
export const inspectSchema = object(
  { projectId: searchSchema.properties.projectId },
  ['projectId'],
  '读取关闭的剪映草稿时间线。'
);
const byType = new Map(timelineSchemas.map((s) => [s.properties.type.const, s]));
export const isTimelineOperation = (type) => byType.has(type);
function invalid(message) {
  throw new BlueprintKitError('INVALID_OPERATIONS', message);
}

// Validate the subset of JSON Schema used above even with clients that skip validation.
export function checkSchema(schema, value, key) {
  if (schema.type === 'object') {
    if (!value || Array.isArray(value) || typeof value !== 'object') invalid(key + ' must be an object');
    for (const k of schema.required) if (!Object.hasOwn(value, k)) invalid(key + '.' + k + ' is required');
    for (const [k, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, k)) invalid(key + ' unknown field: ' + k);
      checkSchema(schema.properties[k], v, key + '.' + k);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems || (schema.uniqueItems && new Set(value).size !== value.length))
      invalid(key + ' must be a nonempty array matching the schema');
    value.forEach((v, i) => checkSchema(schema.items, v, key + '[' + i + ']'));
  } else if (schema.type === 'string') {
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      (schema.pattern && !new RegExp(schema.pattern).test(value)) ||
      value.length > schema.maxLength ||
      (schema.enum && !schema.enum.includes(value)) ||
      (schema.const && value !== schema.const)
    )
      invalid(key + ' is invalid');
  } else if (
    !Number.isFinite(value) ||
    (schema.type === 'integer' && !Number.isSafeInteger(value)) ||
    value < schema.minimum ||
    value > schema.maximum ||
    value <= schema.exclusiveMinimum
  )
    invalid(key + ' out of range');
}

function timestamp(t) {
  const m = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(t);
  if (!m) invalid('Invalid SRT timestamp: ' + t);
  const ms = ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]);
  if (ms > 2147483647) invalid('SRT timestamp too large');
  return ms;
}
export function parseSrt(body) {
  const src = body
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!src || /[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/.test(src)) invalid('Expected nonempty UTF-8 SRT');
  let prev = -1;
  return src.split(/\n[ \t]*\n+/).map((block, i) => {
    const lines = block.trim().split('\n');
    if (/^\d+$/.test(lines[0].trim())) lines.shift();
    const time = (lines.shift() || '').trim().split(/\s*-->\s*/);
    const text = lines.join('\n').trim();
    if (time.length !== 2 || !text || text.includes('-->')) invalid('Invalid SRT cue ' + (i + 1));
    const startMs = timestamp(time[0]),
      endMs = timestamp(time[1]);
    if (startMs < prev || endMs <= startMs) invalid('SRT cues must be ordered with positive duration at ' + (i + 1));
    prev = startMs;
    return { text, startMs, durationMs: endMs - startMs };
  });
}
export function readCues(path) {
  return parseSrt(readFileSync(path, 'utf8'));
}

export function validateTimelineOperation(op, index) {
  const name = 'operations[' + index + ']';
  checkSchema(byType.get(op.type), op, name);
  if (op.path && !statSync(op.path, { throwIfNoEntry: false })?.isFile()) invalid(name + '.path must be an existing file');
  if (op.type === 'add_srt') {
    if (op.speed !== undefined && !op.voiceId) invalid('speed requires voiceId');
    readCues(op.path);
  }
  if (op.type === 'add_audio' && op.durationMs && (op.fadeInMs ?? 0) + (op.fadeOutMs ?? 0) > op.durationMs)
    invalid('Audio fades exceed clip duration');
  if (op.type === 'add_keyframes') {
    let last = -1;
    for (const f of op.frames) {
      const props = Object.keys(f).filter((k) => k !== 'timeMs');
      if (!props.length || f.timeMs <= last) invalid('Expected increasing timeMs and at least one property per frame');
      if (props.includes('volume') && (props.length !== 1 || !['main', 'audio'].includes(op.target)))
        invalid('volume must be a standalone audio or main video keyframe');
      if (op.target === 'audio' && !props.includes('volume')) invalid('Audio supports volume only');
      last = f.timeMs;
    }
  }
  return structuredClone(op);
}
