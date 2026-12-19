import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isStandaloneHelperGguf,
  parseSplitGguf,
  findMatchingShardNames,
} from '../lib/models.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('lib/models.mjs helper filtering and split-shard matching', () => {
  it('excludes standalone MTP sidecars, mmproj, and ngram helpers while keeping merged -mtp models', () => {
    assert.equal(isStandaloneHelperGguf('mtp-Qwen3.8-27B-Q4_0.gguf', 'mtp-Qwen3.8-27B-Q4_0.gguf'), true);
    assert.equal(isStandaloneHelperGguf('mtp_draft.gguf', 'mtp_draft.gguf'), true);
    assert.equal(isStandaloneHelperGguf('head.gguf', 'mtp/head.gguf'), true);
    assert.equal(isStandaloneHelperGguf('mmproj-BF16.gguf', 'mmproj-BF16.gguf'), true);
    assert.equal(isStandaloneHelperGguf('model.gguf', 'ngram/model.gguf'), true);

    assert.equal(isStandaloneHelperGguf('Qwen3.8-27B-Q4_0-mtp.gguf', 'Qwen3.8-27B-Q4_0-mtp.gguf'), false);
    assert.equal(isStandaloneHelperGguf('gemma-4-12b-it-Q4_K_M.gguf', 'gemma-4-12b-it-Q4_K_M.gguf'), false);
  });

  it('parses and groups split GGUF shards cleanly', () => {
    const parsed = parseSplitGguf('Qwen-35B-Q4_K_M-00001-of-00003.gguf');
    assert.deepEqual(parsed, { prefix: 'Qwen-35B-Q4_K_M', index: '00001', total: '00003' });
    assert.equal(parseSplitGguf('single.gguf'), null);

    const shards = findMatchingShardNames('Qwen-35B-Q4_K_M-00001-of-00003.gguf', [
      'other.gguf',
      'Qwen-35B-Q4_K_M-00003-of-00003.gguf',
      'Qwen-35B-Q4_K_M-00001-of-00003.gguf',
      'Qwen-35B-Q4_K_M-00002-of-00003.gguf',
    ]);
    assert.deepEqual(shards, [
      'Qwen-35B-Q4_K_M-00001-of-00003.gguf',
      'Qwen-35B-Q4_K_M-00002-of-00003.gguf',
      'Qwen-35B-Q4_K_M-00003-of-00003.gguf',
    ]);
  });

  it('deletes split shards, .part files, unreferenced mmproj, presets, and clears stale defaultModel', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-models-test-'));
    const homeDir = path.join(tmpRoot, 'home');
    const llamaDir = path.join(tmpRoot, 'llama');
    const modelsDir = path.join(llamaDir, 'models');
    const loomDataDir = path.join(homeDir, '.local', 'share', 'loom');

    await fs.mkdir(modelsDir, { recursive: true });
    await fs.mkdir(loomDataDir, { recursive: true });

    await fs.writeFile(path.join(modelsDir, 'demo-00001-of-00002.gguf'), 'GGUF1');
    await fs.writeFile(path.join(modelsDir, 'demo-00002-of-00002.gguf'), 'GGUF2');
    await fs.writeFile(path.join(modelsDir, 'demo-00002-of-00002.gguf.part'), 'PART');
    await fs.writeFile(path.join(modelsDir, 'mmproj-demo.gguf'), 'MMDEMO');
    await fs.writeFile(path.join(modelsDir, 'keep.gguf'), 'GGUFKEEP');
    await fs.writeFile(path.join(modelsDir, 'mmproj-keep.gguf'), 'MMKEEP');

    await fs.writeFile(
      path.join(llamaDir, 'model-configs.ini'),
      [
        'version = 1',
        '',
        '[*]',
        'ngl = 999',
        '',
        '[demo-64k]',
        `model = ${path.join(modelsDir, 'demo-00001-of-00002.gguf')}`,
        `mmproj = ${path.join(modelsDir, 'mmproj-demo.gguf')}`,
        'c = 65536',
        'load-on-startup = true',
        '',
        '[keep-64k]',
        `model = ${path.join(modelsDir, 'keep.gguf')}`,
        `mmproj = ${path.join(modelsDir, 'mmproj-keep.gguf')}`,
        'c = 65536',
        '',
      ].join('\n'),
      'utf8'
    );

    await fs.writeFile(
      path.join(loomDataDir, 'settings.json'),
      JSON.stringify({ defaultModel: 'demo-64k' }, null, 2),
      'utf8'
    );

    try {
      const script = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs/promises';
        import path from 'node:path';
        import { listLocalModels, deleteModelCompletely, MODELS_DIR, PRESETS_FILE } from './lib/models.mjs';
        import { readSettings } from './lib/config.mjs';

        const inv = await listLocalModels({ online: false, models: [] });
        assert.equal(inv.models.length, 2);
        const demo = inv.models.find((m) => m.filename === 'demo-00001-of-00002.gguf');
        assert.equal(demo.shardCount, 2);
        assert.equal(demo.totalSizeBytes, 5 + 5 + 6);

        const del1 = await deleteModelCompletely('demo-00001-of-00002.gguf');
        assert.equal(del1.systemdSkipped, true);
        assert.deepEqual(del1.deletedFiles.sort(), [
          'demo-00001-of-00002.gguf',
          'demo-00002-of-00002.gguf',
          'demo-00002-of-00002.gguf.part',
          'mmproj-demo.gguf',
        ].sort());
        assert.equal(del1.nextDefaultPreset, 'keep-64k');

        const s1 = await readSettings();
        assert.equal(s1.defaultModel, 'keep-64k');

        const del2 = await deleteModelCompletely('keep.gguf');
        assert.equal(del2.systemdSkipped, true);
        assert.deepEqual(del2.deletedFiles.sort(), ['keep.gguf', 'mmproj-keep.gguf'].sort());
        assert.equal(del2.nextDefaultPreset, null);

        const s2 = await readSettings();
        assert.equal(s2.defaultModel, '');

        const remaining = await fs.readdir(MODELS_DIR);
        assert.deepEqual(remaining, []);

        const iniText = await fs.readFile(PRESETS_FILE, 'utf8');
        assert.ok(!iniText.includes('[demo-64k]'));
        assert.ok(!iniText.includes('[keep-64k]'));
      `;

      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOME: homeDir,
          LOOM_LLAMA_DIR: llamaDir,
          DBUS_SESSION_BUS_ADDRESS: '',
          XDG_RUNTIME_DIR: path.join(tmpRoot, 'no-systemd'),
        },
        stdio: 'pipe',
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects path traversal, control characters, and INI injection in applyOptimisedPreset and HF repo validation', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-models-sec-'));
    const homeDir = path.join(tmpRoot, 'home');
    const llamaDir = path.join(tmpRoot, 'llama');
    await fs.mkdir(path.join(llamaDir, 'models'), { recursive: true });
    await fs.mkdir(path.join(homeDir, '.local', 'share', 'loom'), { recursive: true });

    try {
      const script = `
        import assert from 'node:assert/strict';
        import {
          applyOptimisedPreset,
          inspectHfRepo,
          isValidRepoId,
          sanitiseFilename,
          searchHfModels,
          startModelDownload,
        } from './lib/models.mjs';

        for (const badFile of [
          'model.gguf\\n[evil]\\nx = 1',
          'model\\r.gguf',
          'model\\x00.gguf',
          '../../etc/passwd.gguf',
          'sub/../model.gguf',
          'not-a-gguf.bin',
        ]) {
          assert.throws(() => sanitiseFilename(badFile), /Invalid GGUF filename/);
          await assert.rejects(
            () => applyOptimisedPreset({ filename: badFile, sizeBytes: 1024, setAsDefault: false, restartServer: false }),
            /Invalid GGUF filename/
          );
          await assert.rejects(
            () => applyOptimisedPreset({ filename: 'valid.gguf', mmprojFilename: badFile, sizeBytes: 1024, setAsDefault: false, restartServer: false }),
            /Invalid GGUF filename/
          );
        }

        for (const badRepo of ['owner/../evil', '../repo', 'owner/repo\\n[x]', 'owner/repo\\x07']) {
          assert.equal(isValidRepoId(badRepo), false);
          await assert.rejects(() => inspectHfRepo(badRepo), /Invalid Hugging Face repository ID/);
          await assert.rejects(() => startModelDownload({ repoId: badRepo, rfilename: 'a.gguf' }), /Invalid Hugging Face repository ID/);
          await assert.rejects(
            () => applyOptimisedPreset({ repoId: badRepo, filename: 'valid.gguf', sizeBytes: 1024, setAsDefault: false, restartServer: false }),
            /Invalid Hugging Face repository ID/
          );
        }

        await assert.rejects(() => searchHfModels('qwen\\n[evil]'), /Invalid Hugging Face query/);
        await assert.rejects(() => searchHfModels('owner/../evil'), /Invalid Hugging Face query/);
      `;

      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOME: homeDir,
          LOOM_LLAMA_DIR: llamaDir,
          DBUS_SESSION_BUS_ADDRESS: '',
          XDG_RUNTIME_DIR: path.join(tmpRoot, 'no-systemd'),
        },
        stdio: 'pipe',
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
