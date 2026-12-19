import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MCP_SERVERS } from '../lib/config.mjs';
import { formatMcpToolOutput } from '../lib/chat-agent.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Default Sculta MCP integration', () => {
  it('defines sculta in DEFAULT_MCP_SERVERS with npx stdio bridge disabled by default', () => {
    assert.ok(DEFAULT_MCP_SERVERS.sculta, 'DEFAULT_MCP_SERVERS should include sculta');
    assert.equal(DEFAULT_MCP_SERVERS.sculta.command, 'npx');
    assert.deepEqual(DEFAULT_MCP_SERVERS.sculta.args, ['-y', '-p', 'sculta-3d', 'sculta-mcp']);
    assert.equal(DEFAULT_MCP_SERVERS.sculta.enabled, false);
  });

  it('seeds sculta once into mcp-servers.json and respects user deletion afterwards', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-sculta-seed-'));
    try {
      const script = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs/promises';
        import path from 'node:path';
        import { ensureInitialised, readMcpConfig, writeMcpConfig, SKILLS_DIR } from './lib/config.mjs';

        await ensureInitialised();
        const cfg1 = await readMcpConfig();
        assert.equal(cfg1.mcpServers.sculta?.command, 'npx');
        assert.deepEqual(cfg1.mcpServers.sculta?.args, ['-y', '-p', 'sculta-3d', 'sculta-mcp']);
        assert.equal(cfg1.mcpServers.sculta?.enabled, false);

        const scultaSkill = await fs.readFile(path.join(SKILLS_DIR, 'sculta-3d', 'SKILL.md'), 'utf8');
        assert.match(scultaSkill, /name: sculta-3d/);

        // Simulate user deleting sculta and re-running ensureInitialised()
        delete cfg1.mcpServers.sculta;
        await writeMcpConfig(cfg1);
        await ensureInitialised();
        const cfg2 = await readMcpConfig();
        assert.equal(cfg2.mcpServers.sculta, undefined);
      `;

      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: tmpHome },
        stdio: 'pipe',
      });
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it('omits oversized inline base64 image payloads from MCP tool output while preserving text', () => {
    const hugeBase64 = 'A'.repeat(4000);
    const formatted = formatMcpToolOutput({
      content: [
        { type: 'text', text: 'WT=ok NM=0 B=0' },
        { type: 'image', mimeType: 'image/png', data: hugeBase64 },
      ],
    });
    assert.equal(formatted.content[0].text, 'WT=ok NM=0 B=0');
    assert.equal(formatted.content[1].type, 'image');
    assert.equal(formatted.content[1].omittedBase64Chars, 4000);
    assert.equal(formatted.content[1].data, undefined);
  });
});
