import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DraftRuntimeClient } from '../src/draft-runtime.mjs';
import {
  parseNativeSearchResult,
  sanitizeNativeResourceItem,
  validatePlatformResourceId,
  verifyExactBoundResource,
} from '../src/native-catalog.mjs';

function createClientWithFakeGateway({ wsDir, draftDir, handler }) {
  const log = [];
  const gateway = {
    async request(domain, op, params) {
      log.push({ domain, op, args: params?.args ?? null });
      return handler(domain, op, params);
    },
    async runEditJob(op, _sessionId, params) {
      log.push({ domain: 'edit', op, args: params?.args ?? null });
      return handler('edit', op, params);
    },
    async close() {},
  };
  const client = new DraftRuntimeClient({ gateway, workspaceDir: wsDir });
  client._health = { ready: true, editOperationProtocol: 'v2' };
  client._session = {
    sessionId: 'sess-a0',
    draftDir,
    draftInfoPath: join(draftDir, 'draft_info.json'),
    draftRef: 'local://a0-test',
    workspaceDir: wsDir,
    revision: 1,
    baseRevision: 1,
    segmentCount: 2,
    needsRefresh: false,
  };
  return { client, log };
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function setupTempEnv(resourceMap) {
  const root = mkdtempSync(join(tmpdir(), 'jyj-r4-a0-'));
  const draftDir = join(root, 'draft');
  const wsDir = join(root, 'ws');
  mkdirSync(draftDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const draftInfoPath = join(draftDir, 'draft_info.json');
  writeFileSync(draftInfoPath, '{"fake":"canonical"}');
  if (resourceMap !== undefined) {
    writeFileSync(join(wsDir, 'resource_map.json'), typeof resourceMap === 'string' ? resourceMap : JSON.stringify(resourceMap));
  }
  return { root, draftDir, wsDir, draftInfoPath };
}

test('R4-A0: 19-digit platform IDs stay exact strings and numeric IDs are rejected', () => {
  assert.equal(validatePlatformResourceId('6724845717472416269'), '6724845717472416269');
  assert.equal(validatePlatformResourceId(' 7647472397662063914 '), '7647472397662063914');
  assert.throws(() => validatePlatformResourceId(6724845717472416269), (e) => e.code === 'INVALID_OPTIONS');
  assert.throws(() => validatePlatformResourceId(''), (e) => e.code === 'INVALID_OPTIONS');
  assert.throws(() => validatePlatformResourceId('vimo://6724845717472416269'), (e) => e.code === 'INVALID_OPTIONS');
});

test('R4-A0: availabilityStatus is never "available" solely from platform ID presence', () => {
  const item = sanitizeNativeResourceItem({
    asset_id: 'transition1',
    resource_id: '6724845717472416269',
    lyra_resource: 'vimo://6724845717472416269',
    title: '叠化',
    type: 'transition',
    cover_url: 'https://cdn.example/c.png?x-expires=1&x-signature=TOPSECRET',
  }, { keyword: '叠化', workspaceBound: false });

  assert.equal(item.platformResourceId, '6724845717472416269');
  assert.equal(item.availabilityStatus, 'unknown');
  assert.equal(item.bindingStatus, 'not_bound');
  assert.equal(item.verificationStage, 'searched_only');
  assert.equal(item.workspaceAssetRef, null);
  assert.doesNotMatch(JSON.stringify(item), /TOPSECRET|x-signature|x-expires/);

  const searchRes = parseNativeSearchResult({
    persisted: false,
    search_results: [{ assets: [{ asset_id: 't1', resource_id: '6724845717472416269', lyra_resource: 'vimo://6724845717472416269', title: '叠化', type: 'transition' }] }],
  }, { type: 'transition', keyword: '叠化', limit: 5, workspaceBound: false });
  assert.equal(searchRes.candidates[0].availabilityStatus, 'unknown');
  assert.equal(searchRes.candidates[0].verificationStage, 'searched_only');
});

test('R4-A0: searchNativeResources throws NATIVE_RESOURCE_SEARCH_FAILED on non-zero err_code', async () => {
  const env = setupTempEnv([]);
  try {
    const { client, log } = createClientWithFakeGateway({
      wsDir: env.wsDir,
      draftDir: env.draftDir,
      handler: () => ({
        ok: true,
        envelope: {
          err_code: -100099,
          err_msg: 'gateway failed https://cdn.example/x?x-signature=SECRET&x-expires=99',
          result: { search_results: [{ assets: [] }] },
        },
      }),
    });
    await assert.rejects(
      () => client.searchNativeResources({ type: 'transition', keyword: '叠化', limit: 5 }),
      (e) => {
        assert.equal(e.code, 'NATIVE_RESOURCE_SEARCH_FAILED');
        assert.doesNotMatch(JSON.stringify(e), /SECRET|x-signature|x-expires/);
        return true;
      },
    );
    assert.equal(log.some((l) => l.op === 'applyBlueprintTarget' || l.op === 'writeFile'), false);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test('R4-A0: all 7 negative gateway injection cases reject with 0 apply / 0 write / 0 mirror', async () => {
  const validId = '6724845717472416269';
  const wrongId = '9999999999999999991';
  const cases = [
    {
      name: '1. wrong resourceId with assets[0] candidate present (no fallback!)',
      resourceId: wrongId,
      type: 'transition',
      resourceMap: [{ asset_id: 'transition1', type: 'transition', resource_id: validId, lyra_resource: `vimo://${validId}` }],
      raw: {
        ok: true,
        envelope: {
          err_code: 0,
          result: {
            persisted: true,
            resolved_assets: [{
              asset_id: 'transition1',
              type: 'transition',
              resource_id: validId,
              lyra_resource: `vimo://${validId}`,
              title: '叠化',
              cover_url: 'https://cdn.example/x.jpg?x-signature=LEAK1&x-expires=99',
            }],
          },
        },
      },
      expectedCode: 'NATIVE_RESOURCE_NOT_FOUND',
    },
    {
      name: '2. matched ID but wrong type',
      resourceId: validId,
      type: 'transition',
      resourceMap: [{ asset_id: 'filter1', type: 'filter', resource_id: validId, lyra_resource: `vimo://${validId}` }],
      raw: {
        ok: true,
        envelope: {
          err_code: 0,
          result: {
            persisted: true,
            resolved_assets: [{ asset_id: 'filter1', type: 'filter', resource_id: validId, lyra_resource: `vimo://${validId}`, title: '叠化' }],
          },
        },
      },
      expectedCode: 'NATIVE_RESOURCE_TYPE_MISMATCH',
    },
    {
      name: '3. resource_id contradicts lyra_resource',
      resourceId: validId,
      type: 'transition',
      resourceMap: [{ asset_id: 'transition1', type: 'transition', resource_id: validId }],
      raw: {
        ok: true,
        envelope: {
          err_code: 0,
          result: {
            persisted: true,
            resolved_assets: [{ asset_id: 'transition1', type: 'transition', resource_id: validId, lyra_resource: `vimo://${wrongId}`, title: '叠化' }],
          },
        },
      },
      expectedCode: 'NATIVE_RESOURCE_CONFLICT',
    },
    {
      name: '4. empty/missing asset_id',
      resourceId: validId,
      type: 'transition',
      resourceMap: [],
      raw: {
        ok: true,
        envelope: {
          err_code: 0,
          result: {
            persisted: true,
            resolved_assets: [{ asset_id: '   ', type: 'transition', resource_id: validId, lyra_resource: `vimo://${validId}`, title: '叠化' }],
          },
        },
      },
      expectedCode: 'NATIVE_RESOURCE_BIND_INVALID',
    },
    {
      name: '5. duplicate ambiguous matches with distinct asset_ids',
      resourceId: validId,
      type: 'transition',
      resourceMap: [{ asset_id: 'transition1', type: 'transition', resource_id: validId }],
      raw: {
        ok: true,
        envelope: {
          err_code: 0,
          result: {
            persisted: true,
            resolved_assets: [
              { asset_id: 'transition1', type: 'transition', resource_id: validId, lyra_resource: `vimo://${validId}`, title: '叠化' },
              { asset_id: 'transition2', type: 'transition', resource_id: validId, lyra_resource: `vimo://${validId}`, title: '叠化' },
            ],
          },
        },
      },
      expectedCode: 'NATIVE_RESOURCE_AMBIGUOUS',
    },
    {
      name: '6. non-zero err_code even when candidate assets are present',
      resourceId: validId,
      type: 'transition',
      resourceMap: [{ asset_id: 'transition1', type: 'transition', resource_id: validId, lyra_resource: `vimo://${validId}` }],
      raw: {
        ok: true,
        envelope: {
          err_code: -100042,
          err_msg: 'bind denied https://cdn.example/fail?x-signature=LEAK2',
          result: {
            persisted: false,
            resolved_assets: [{ asset_id: 'transition1', type: 'transition', resource_id: validId, lyra_resource: `vimo://${validId}`, title: '叠化' }],
          },
        },
      },
      expectedCode: 'NATIVE_RESOURCE_BIND_FAILED',
    },
    {
      name: '7a. resource_map.json missing',
      resourceId: validId,
      type: 'transition',
      resourceMap: undefined,
      raw: {
        ok: true,
        envelope: {
          err_code: 0,
          result: {
            persisted: true,
            resolved_assets: [{ asset_id: 'transition1', type: 'transition', resource_id: validId, lyra_resource: `vimo://${validId}`, title: '叠化' }],
          },
        },
      },
      expectedCode: 'NATIVE_RESOURCE_MAP_MISMATCH',
    },
    {
      name: '7b. resource_map.json lacks matching entry',
      resourceId: validId,
      type: 'transition',
      resourceMap: [{ asset_id: 'transition99', type: 'transition', resource_id: wrongId, lyra_resource: `vimo://${wrongId}` }],
      raw: {
        ok: true,
        envelope: {
          err_code: 0,
          result: {
            persisted: true,
            resolved_assets: [{ asset_id: 'transition1', type: 'transition', resource_id: validId, lyra_resource: `vimo://${validId}`, title: '叠化' }],
          },
        },
      },
      expectedCode: 'NATIVE_RESOURCE_MAP_MISMATCH',
    },
  ];

  for (const tc of cases) {
    const env = setupTempEnv(tc.resourceMap);
    const beforeHash = sha256(env.draftInfoPath);
    try {
      const { client, log } = createClientWithFakeGateway({
        wsDir: env.wsDir,
        draftDir: env.draftDir,
        handler: () => tc.raw,
      });
      await assert.rejects(
        () => client.bindNativeResource({ resourceId: tc.resourceId, type: tc.type }),
        (e) => {
          assert.equal(e.code, tc.expectedCode, `${tc.name}: expected ${tc.expectedCode}, got ${e.code} (${e.message})`);
          assert.doesNotMatch(JSON.stringify(e), /LEAK1|LEAK2|x-signature|x-expires/, `${tc.name}: leaked signed URL`);
          return true;
        },
        tc.name,
      );
      assert.equal(sha256(env.draftInfoPath), beforeHash, `${tc.name}: draft_info.json mutated`);
      assert.equal(log.filter((l) => l.op === 'applyBlueprintTarget' || l.op === 'writeFile').length, 0, `${tc.name}: unexpected apply/write`);
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  }
});

test('R4-A0: valid bindNativeResource verifies resource_map and regression-checks filter/effect/font', async () => {
  const specs = [
    { type: 'transition', id: '6724845717472416269', title: '叠化', assetId: 'transition2' },
    { type: 'filter', id: '7123456789012345678', title: '黑白质感', assetId: 'filter1' },
    { type: 'effect', id: '7234567890123456789', title: '模糊', assetId: 'effect1' },
    { type: 'font', id: '7345678901234567890', title: '字语叙黑体-超粗', assetId: 'font1' },
  ];
  for (const s of specs) {
    const env = setupTempEnv([{
      asset_id: s.assetId,
      type: s.type,
      resource_id: s.id,
      lyra_resource: `vimo://${s.id}`,
      title: s.title,
    }]);
    try {
      const { client } = createClientWithFakeGateway({
        wsDir: env.wsDir,
        draftDir: env.draftDir,
        handler: () => ({
          ok: true,
          envelope: {
            err_code: 0,
            result: {
              persisted: true,
              search_strategy: 'exact_id',
              resolved_assets: [{
                asset_id: s.assetId,
                type: s.type,
                resource_id: s.id,
                lyra_resource: `vimo://${s.id}`,
                title: s.title,
                cover_url: 'https://cdn.example/ok.png?x-signature=HIDE',
              }],
            },
          },
        }),
      });
      const res = await client.bindNativeResource({ resourceId: s.id, type: s.type, keyword: s.title });
      assert.equal(res.bound.workspaceAssetRef, s.assetId);
      assert.equal(res.bound.platformResourceId, s.id);
      assert.equal(res.bound.bindingStatus, 'bound_in_workspace');
      assert.equal(res.bound.verificationStage, 'bound_in_workspace');
      assert.equal(res.bound.availabilityStatus, 'unknown');
      assert.equal(res.bound.resourceMapVerified, true);
      assert.equal(res.commitStats.applyAttempts, 0);
      assert.equal(res.commitStats.writeAttempts, 0);
      assert.doesNotMatch(JSON.stringify(res), /HIDE|x-signature/);
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  }
});

test('R4-A0: verifyExactBoundResource accepts matching entry without duplicate asset_id', () => {
  const out = verifyExactBoundResource({
    rawResult: {
      ok: true,
      envelope: {
        err_code: 0,
        result: {
          resolved_assets: [{ asset_id: 'transition3', type: 'transition', resource_id: '6724845717472416269', lyra_resource: 'vimo://6724845717472416269', title: '叠化' }],
        },
      },
    },
    expectedType: 'transition',
    expectedResourceId: '6724845717472416269',
    resourceMap: [{ asset_id: 'transition3', type: 'transition', lyra_resource: 'vimo://6724845717472416269' }],
    keyword: '叠化',
  });
  assert.equal(out.workspaceAssetRef, 'transition3');
  assert.equal(out.matchQuality, 'exact_title');
});
