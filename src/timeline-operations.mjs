import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseAttrs, decodeXmlEntities } from './blueprint-kit.mjs';
import { buildAbsoluteTextXml, escapeTemplateLiteral } from './draft-runtime.mjs';
import { BlueprintKitError } from './errors.mjs';
import { readCues } from './timeline-schema.mjs';

function fail(code, message) {
  throw new BlueprintKitError(code, message);
}
function ensure(ok, message) {
  if (!ok) fail('INVALID_OPERATIONS', message);
}
function verify(ok, what) {
  if (!ok) fail('DRAFT_READBACK_MISMATCH', 'Native readback mismatch: ' + what);
}
const uid = (prefix) => prefix + '-' + randomUUID().slice(0, 12);
const safeId = (value) => {
  ensure(typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value), 'Unsupported or missing segment/resource ID');
  return value;
};
function append(id, xml) {
  const selector = id === null ? 'multi' : '#' + safeId(id);
  return 'draft.select("' + selector + '").appendXml(`' + escapeTemplateLiteral(xml) + '`);';
}

// Only index direct segment children of main/multi. A nested effect's time or
// keyframes must not be mistaken for the containing clip's properties.
export function timeline(xml) {
  const groups = { main: [], image: [], text: [], subtitle: [], audio: [] };
  const stack = [];
  let clip;
  for (const m of xml.matchAll(/<(\/?)([\w:-]+)\b([^>]*?)(\/?)>/g)) {
    const [, closing, tag, raw, selfClosing] = m;
    if (closing) {
      if (stack.pop() !== tag) fail('DRAFT_XML_UNSUPPORTED', 'Malformed native XML');
      if (clip && stack.length < clip.depth) clip = null;
      continue;
    }
    const attrs = parseAttrs(raw),
      parent = stack.at(-1);
    if (tag === 'draft') groups.canvas = { width: Number(attrs.width), height: Number(attrs.height) };
    const group =
      parent === 'main' && ['video', 'image'].includes(tag)
        ? 'main'
        : parent === 'multi' && ['image', 'text', 'subtitle', 'audio'].includes(tag)
          ? tag
          : null;
    if (group) {
      const item = { id: attrs.id, kind: tag, index: groups[group].length, ref: attrs.ref };
      if (attrs.volume !== undefined) item.volume = Number(attrs.volume);
      groups[group].push(item);
      clip = { item, depth: stack.length + 1 };
    } else if (clip) {
      const item = clip.item;
      if (stack.length === clip.depth) {
        if (tag === 'time') {
          item.durationMs = Number(attrs.duration);
          item.startMs = Number(attrs.start ?? 0);
          item.materialStartMs = Number(attrs.material_start ?? 0);
        } else if (tag === 'transition') item.transition = { ref: attrs.ref, durationMs: Number(attrs.duration) };
        else if (tag === 'fade') item.fade = { in: Number(attrs.in ?? 0), out: Number(attrs.out ?? 0) };
        else if (tag === 'speech_origin_text') item.originTextId = attrs.text_id;
        else if (tag === 'speech') item.speechRef = attrs.ref;
        else if (tag === 'keyframes') item.frames = [];
      } else if (stack.length === clip.depth + 1) {
        if (tag === 'sub' && parent === 'content') item.text = (item.text ?? '') + decodeXmlEntities(attrs.text ?? '');
        if (tag === 'keyframe' && parent === 'keyframes') item.frames.push(attrs);
      }
    }
    if (!selfClosing) stack.push(tag);
    else if (group) clip = null;
  }
  if (stack.length) fail('DRAFT_XML_UNSUPPORTED', 'Incomplete native XML');
  let start = 0;
  for (const item of groups.main) {
    item.startMs = start;
    start += item.durationMs;
  }
  return groups;
}

export async function searchAssets(runtime, { type, keyword, limit = 20 }) {
  const response = await runtime._runEmbedded([
    'draft',
    'blueprint',
    'resource',
    '--search',
    JSON.stringify({ search: [{ type, keyword, limit }] }),
  ]);
  const data = response.envelope.result;
  const items = (data.items ?? [])
    .filter((i) => i.type === type && typeof i.resource_id === 'string')
    .map((i) => ({ resourceId: i.resource_id, title: i.title, type }));
  if (!items.length && data.failed_count) fail('RESOURCE_SEARCH_FAILED', 'JianYing resource search failed');
  return { items, failedCount: data.failed_count ?? 0 };
}

async function bind(runtime, type, resourceId) {
  const { workspaceDir } = runtime.getSessionInfo();
  await runtime._runEmbedded([
    'draft',
    'blueprint',
    'resource',
    '--workspace',
    workspaceDir,
    '--import',
    JSON.stringify([{ type, id: resourceId }]),
  ]);
  const entries = JSON.parse(readFileSync(join(workspaceDir, 'resource_map.json'), 'utf8'));
  const entry = entries.find((i) => i.resource_id === resourceId && i.type === type);
  if (!entry) fail('RESOURCE_BIND_FAILED', 'No matching ' + type + ' for ' + resourceId);
  return { ref: safeId(entry.asset_id), title: entry.title, resourceId };
}

async function apply(runtime, script, check) {
  await runtime._stageSelection(script);
  // Check the native effective state before committing the returned snapshot.
  let verified;
  const applied = await runtime._applyStagedEdit(() => {
    verified = check(timeline(runtime.readXml()));
  });
  return { revision: applied.revision, ...verified };
}

async function audio(runtime, op) {
  const { assetRef, entry, durationMs } = await runtime._importMediaResource(op.path);
  ensure(!entry.type || entry.type === 'audio', 'add_audio requires an audio file');
  const sourceMs = durationMs ?? runtime._probeMediaDurationMs(op.path);
  const { startMs = 0, materialStartMs = 0, volume = 100, fadeInMs = 0, fadeOutMs = 0 } = op;
  ensure(sourceMs > 0, 'Cannot determine audio source duration');
  const length = op.durationMs ?? sourceMs - materialStartMs;
  ensure(length > 0 && materialStartMs + length <= sourceMs, 'Audio range exceeds source duration ' + sourceMs + 'ms');
  ensure(fadeInMs + fadeOutMs <= length, 'Audio fades exceed clip duration');
  const id = uid('sound');
  const fade = fadeInMs || fadeOutMs ? '<fade in="' + fadeInMs + '" out="' + fadeOutMs + '"/>' : '';
  const xml =
    '<audio id="' +
    id +
    '" ref="' +
    safeId(assetRef) +
    '" volume="' +
    volume +
    '">' +
    '<time start="' +
    startMs +
    '" duration="' +
    length +
    '" material_start="' +
    materialStartMs +
    '"/>' +
    fade +
    '</audio>';
  return apply(runtime, append(null, xml), (state) => {
    const clip = state.audio.find((i) => i.id === id);
    verify(
      clip &&
        clip.ref === assetRef &&
        clip.durationMs > 0 &&
        Math.abs(clip.startMs - startMs) <= 50 &&
        Math.abs(clip.durationMs - length) <= 50 &&
        Math.abs(clip.materialStartMs - materialStartMs) <= 50 &&
        Math.abs((clip.volume ?? 100) - volume) < 0.1 &&
        (!fade || (clip.fade?.in === fadeInMs && clip.fade?.out === fadeOutMs)),
      'audio ' + id
    );
    return { clip };
  });
}

async function transition(runtime, op, state) {
  const left = state.main[op.afterIndex],
    right = state.main[op.afterIndex + 1];
  ensure(left && right, 'Transition needs two adjacent main clips');
  ensure(!left.transition, 'The cut already has a transition');
  ensure(op.durationMs <= Math.min(left.durationMs, right.durationMs), 'Transition exceeds clip duration');
  const asset = await bind(runtime, 'transition', op.transitionId);
  const xml = '<transition ref="' + asset.ref + '" duration="' + op.durationMs + '"/>';
  return apply(runtime, append(left.id, xml), (data) => {
    const actual = data.main.find((i) => i.id === left.id)?.transition;
    verify(actual?.ref === asset.ref && Math.abs(actual.durationMs - op.durationMs) <= 50, 'transition at ' + left.id);
    return { segmentId: left.id, asset, durationMs: actual.durationMs };
  });
}

async function keyframes(runtime, op, state) {
  const clip = state[op.target][op.index];
  ensure(clip && !clip.frames, 'Missing clip or existing keyframes. Inspect the timeline before editing.');
  ensure(op.frames.at(-1).timeMs <= clip.durationMs, 'Keyframes exceed clip duration');
  const xml = op.frames
    .map(({ timeMs, ...props }) => {
      ensure(props.volume === undefined || ['video', 'audio'].includes(clip.kind), 'Clip has no volume control');
      const layout = props.volume === undefined ? ' layout="absolute"' : '';
      return (
        '<keyframe time="' +
        timeMs +
        '"' +
        layout +
        Object.entries(props)
          .map(([k, v]) => ' ' + k + '="' + v + '"')
          .join('') +
        '/>'
      );
    })
    .join('');
  return apply(runtime, append(clip.id, '<keyframes>' + xml + '</keyframes>'), (data) => {
    const actual = data[op.target].find((i) => i.id === clip.id)?.frames;
    for (const { timeMs, ...props } of op.frames) {
      for (const [k, v] of Object.entries(props)) {
        verify(
          actual?.some((f) => {
            if (!Number.isFinite(Number(f.time)) || Math.abs(Number(f.time) - timeMs) > 50) return false;
            const relative = f['offset_' + k];
            const n = relative?.endsWith('%') ? parseFloat(relative) / 50 : Number(f[k]);
            return Math.abs(n - v) < 0.002;
          }),
          'keyframe ' + k + ' at ' + timeMs + 'ms'
        );
      }
    }
    return { segmentId: clip.id, frames: actual };
  });
}

export function captionPlan(op, state) {
  const linked = new Set(state.audio.map((i) => i.originTextId).filter(Boolean));
  const hasSpeech = (i) => Boolean(i.speechRef || linked.has(i.id));
  const candidates = [...state.subtitle, ...state.text];
  if (op.type === 'add_srt') {
    const cues = readCues(op.path);
    const known = new Map();
    for (const i of candidates) {
      if (!known.has(i.text)) known.set(i.text, []);
      known.get(i.text).push(i.startMs);
    }
    return cues.map((c) => {
      ensure(
        !known.get(c.text)?.some((t) => Math.abs(c.startMs - t) < 50),
        'Duplicate caption at ' + c.startMs + 'ms. Use speak_subtitles on existing cues.'
      );
      if (!known.has(c.text)) known.set(c.text, []);
      known.get(c.text).push(c.startMs);
      return { ...c, id: uid('sub') };
    });
  }
  if (!op.segmentIds) return state.subtitle.filter((i) => !hasSpeech(i));
  return op.segmentIds.map((id) => {
    const item = candidates.find((i) => i.id === id);
    ensure(item && !hasSpeech(item), 'Missing or already voiced caption: ' + id);
    return item;
  });
}

async function captions(runtime, op, state) {
  const cues = captionPlan(op, state);
  if (!cues.length) return { count: 0, skipped: true, reason: 'No unvoiced subtitles' };
  const voice = op.voiceId ? await bind(runtime, 'tone', op.voiceId) : null;
  const speech = voice ? '<speech ref="' + voice.ref + '" speed="' + (op.speed ?? 1) + '"/>' : '';
  const script =
    op.type === 'add_srt'
      ? append(
          null,
          cues
            .map((c) =>
              buildAbsoluteTextXml({ ...c, size: op.size ?? 7, color: op.color, y: op.y ?? -0.7 })
                .replace(/^<text /, '<subtitle ')
                .replace(/<\/text>$/, speech + '</subtitle>')
            )
            .join('')
        )
      : cues.map((c) => append(c.id, speech)).join('');
  return apply(runtime, script, (data) => {
    const texts = new Map([...data.text, ...data.subtitle].map((i) => [i.id, i]));
    const links = new Map(data.audio.filter((i) => i.originTextId).map((i) => [i.originTextId, i]));
    const results = cues.map((c) => {
      const t = texts.get(c.id);
      verify(
        t && t.text === c.text && Math.abs(t.startMs - c.startMs) <= 50 && Math.abs(t.durationMs - c.durationMs) <= 50,
        'caption ' + c.id
      );
      const result = { segmentId: t.id, startMs: t.startMs, durationMs: t.durationMs };
      if (voice) {
        const track = links.get(t.id);
        verify(
          track && track.durationMs > 0 && Math.abs(t.startMs - track.startMs) <= 50,
          'missing or misaligned speech for ' + t.id
        );
        Object.assign(result, {
          audioId: track.id,
          audioStartMs: track.startMs,
          audioDurationMs: track.durationMs,
          overrunMs: Math.max(0, track.startMs + track.durationMs - t.startMs - t.durationMs),
        });
      }
      return result;
    });
    return { count: results.length, voice, cues: results };
  });
}

export async function applyTimelineOperation(runtime, op) {
  await runtime._ensureWorkspaceFresh();
  const state = timeline(runtime.readXml());
  switch (op.type) {
    case 'set_canvas': {
      const script =
        'draft.select("draft").attr("width","' + op.width + '");draft.select("draft").attr("height","' + op.height + '");';
      return apply(runtime, script, (data) => {
        verify(data.canvas?.width === op.width && data.canvas?.height === op.height, 'canvas dimensions');
        return { canvas: data.canvas };
      });
    }
    case 'add_audio':
      return audio(runtime, op);
    case 'add_transition':
      return transition(runtime, op, state);
    case 'add_keyframes':
      return keyframes(runtime, op, state);
    case 'add_srt':
    case 'speak_subtitles':
      return captions(runtime, op, state);
    default:
      fail('INVALID_OPERATIONS', 'Unsupported edit');
  }
}
