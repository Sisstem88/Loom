import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARED_DAG_URL = pathToFileURL(path.join(ROOT_DIR, 'lib', 'dag.mjs')).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/shared/dag.mjs') {
      return { shortCircuit: true, url: SHARED_DAG_URL };
    }
    return nextResolve(specifier, context);
  },
});

import { DEFAULT_SETTINGS } from '../lib/config.mjs';
import { runSwarmTurn } from '../lib/chat-agent.mjs';
import { buildOptimisedPresets, isSwarmModelId } from '../lib/models.mjs';
import {
  SwarmMessageBoard,
  applyAgentSandboxToWorkspace,
  computeSandboxDiff,
  createAgentSandboxes,
  executeSwarmBoardTool,
} from '../lib/swarm.mjs';
import { resolveAncestorMessages } from '../lib/dag.mjs';

const { addSwarmTurnNodes, createEmptyGraph } = await import('../public/js/graph.js');

describe('SmolSwarm preset detection and generation', () => {
  it('recognises SmolSwarm models and generates a 4-slot swarm preset alongside single-slot', () => {
    assert.equal(isSwarmModelId('smolswarm-9b-mixed-128k'), true);
    assert.equal(isSwarmModelId('HuggingFaceSwarms/SmolSwarm-9B-GGUF'), true);
    assert.equal(isSwarmModelId('qwen3.8-27b-64k'), false);

    const opt = buildOptimisedPresets({
      repoId: 'HuggingFaceSwarms/SmolSwarm-9B-GGUF',
      filename: 'SmolSwarm-9B-Mixed-Q5_K_XL.gguf',
      sizeBytes: 6.3 * 1024 ** 3,
      hw: {
        gpuName: 'Test GPU',
        vramTotalGiB: 16,
        ramTotalGiB: 16,
        vramTotalBytes: 16 * 1024 ** 3,
        ramTotalBytes: 16 * 1024 ** 3,
      },
    });

    assert.equal(opt.sampler.family, 'SmolSwarm');
    assert.equal(opt.sampler.reasoningEffort, 'off');
    const swarmSection = opt.sections.find((s) => s.name.endsWith('-swarm'));
    assert.ok(swarmSection, 'expected a -swarm preset section');
    const npEntry = swarmSection.entries.find((e) => e.key === 'np');
    assert.equal(npEntry?.value, '4');
  });
});

describe('SwarmMessageBoard primitives and deadlock handling', () => {
  it('supports post, unread read, and wakes waiting peers when a message arrives', async () => {
    const events = [];
    const board = new SwarmMessageBoard({
      agentIds: ['agent-1', 'agent-2'],
      onPost: (entry) => events.push(entry),
    });

    const waitPromise = board.wait('agent-2', { timeoutSeconds: 5 });
    const postRes = board.post('agent-1', 'Plan: verify equation modulo 7.');
    assert.equal(postRes.ok, true);
    assert.equal(events.length, 1);

    const woken = await waitPromise;
    assert.equal(woken.wokeReason, 'new_message');
    assert.equal(woken.messages.length, 1);
    assert.equal(woken.messages[0].agentId, 'agent-1');

    const emptyUnread = await executeSwarmBoardTool(board, 'agent-2', 'message_board_read', { unread: true });
    assert.equal(emptyUnread.messages.length, 0);
  });

  it('prevents deadlock when all remaining active peers enter wait()', async () => {
    const board = new SwarmMessageBoard({ agentIds: ['agent-1', 'agent-2'] });
    const p1 = board.wait('agent-1', { timeoutSeconds: 10 });
    const p2 = board.wait('agent-2', { timeoutSeconds: 10 });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.wokeReason, 'all_peers_waiting');
    assert.equal(r2.wokeReason, 'all_peers_waiting');
  });
});

describe('Isolated all-equal worker sandboxes and diff application', () => {
  it('isolates concurrent worker writes and applies only the chosen sandbox to workspace', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-swarm-sbx-'));
    const workspaceRoot = path.join(tmp, 'work');
    const sandboxBaseDir = path.join(tmp, 'sandboxes');
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.writeFile(path.join(workspaceRoot, 'notes.txt'), 'initial\n', 'utf8');

    try {
      const { baseline, sandboxes } = await createAgentSandboxes({
        turnId: 'turn_test_1',
        agentIds: ['agent-1', 'agent-2'],
        workspaceRoot,
        sandboxBaseDir,
      });

      await fs.writeFile(path.join(sandboxes.get('agent-1'), 'notes.txt'), 'agent-1 edit\n', 'utf8');
      await fs.writeFile(path.join(sandboxes.get('agent-1'), 'solution.js'), 'export const ans = 42;\n', 'utf8');
      await fs.writeFile(path.join(sandboxes.get('agent-2'), 'notes.txt'), 'agent-2 edit\n', 'utf8');

      // Primary workspace remains untouched before apply
      assert.equal(await fs.readFile(path.join(workspaceRoot, 'notes.txt'), 'utf8'), 'initial\n');

      const diff1 = await computeSandboxDiff(baseline, sandboxes.get('agent-1'));
      assert.deepEqual(diff1.added, ['solution.js']);
      assert.deepEqual(diff1.modified, ['notes.txt']);

      const applied = await applyAgentSandboxToWorkspace({
        turnId: 'turn_test_1',
        agentId: 'agent-1',
        workspaceRoot,
        sandboxBaseDir,
      });
      assert.deepEqual(applied.appliedFiles.sort(), ['notes.txt', 'solution.js']);
      assert.equal(await fs.readFile(path.join(workspaceRoot, 'notes.txt'), 'utf8'), 'agent-1 edit\n');
      assert.equal(await fs.readFile(path.join(workspaceRoot, 'solution.js'), 'utf8'), 'export const ans = 42;\n');

      await assert.rejects(
        () => applyAgentSandboxToWorkspace({ turnId: '../bad', agentId: 'agent-1', workspaceRoot, sandboxBaseDir }),
        /Invalid turnId/
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('runSwarmTurn end-to-end integration and DAG fan-out', () => {
  it('runs multiple parallel workers on a shared board and emits multiplexed SSE events', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-swarm-e2e-'));
    const workspaceRoot = path.join(tmp, 'work');
    const sandboxBaseDir = path.join(tmp, 'sandboxes');
    await fs.mkdir(workspaceRoot, { recursive: true });

    let reqCounter = 0;
    const mockServer = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const sys = body.messages?.[0]?.content || '';
        const agentMatch = sys.match(/You are \*\*(agent-\d+)\*\*/);
        const agentId = agentMatch ? agentMatch[1] : 'agent-1';
        const hasToolReply = body.messages?.some((m) => m.role === 'tool');
        reqCounter++;

        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        if (!hasToolReply) {
          const toolCall =
            agentId === 'agent-1'
              ? {
                  index: 0,
                  id: `call_${reqCounter}`,
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'result.txt', content: `from ${agentId}\n` }),
                  },
                }
              : {
                  index: 0,
                  id: `call_${reqCounter}`,
                  type: 'function',
                  function: {
                    name: 'message_board_post',
                    arguments: JSON.stringify({ message: `${agentId} verified plan.` }),
                  },
                };
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [toolCall] } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `Done by ${agentId}.` } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = mockServer.address().port;

    const events = [];
    try {
      await runSwarmTurn({
        settings: {
          ...DEFAULT_SETTINGS,
          llamaServerUrl: `http://127.0.0.1:${port}`,
          workspaceRoot,
          enableWorkspaceTools: true,
          enableShellTool: false,
        },
        model: 'smolswarm-9b-mixed-128k-swarm',
        messages: [{ role: 'user', content: 'Solve and write result.txt' }],
        agentCount: 2,
        turnId: 'swarm_e2e_1',
        thinkingLevel: 'off',
        sandboxBaseDir,
        sendEvent: (event, data) => events.push({ event, data }),
      });

      assert.ok(events.some((e) => e.event === 'swarm_start' && e.data.agentIds.length === 2));
      assert.ok(events.some((e) => e.event === 'board_post' && e.data.agentId === 'agent-2'));
      const diff1 = events.find((e) => e.event === 'swarm_agent_diff' && e.data.agentId === 'agent-1');
      assert.deepEqual(diff1?.data?.diff?.added, ['result.txt']);
      assert.ok(events.some((e) => e.event === 'done' && e.data.finishReason === 'stop'));

      // Verify graph DAG fan-out and ancestor resolution
      const graph = createEmptyGraph({ model: 'smolswarm-9b-mixed-128k-swarm' });
      const { promptNode, reasoningNodesByAgent } = addSwarmTurnNodes(graph, {
        promptText: 'Solve and write result.txt',
        agentCount: 2,
        turnId: 'swarm_e2e_1',
      });
      assert.equal(Object.keys(reasoningNodesByAgent).length, 2);
      delete reasoningNodesByAgent['agent-2'].data._streaming;
      reasoningNodesByAgent['agent-2'].data.content = 'Verified!';
      const msgs = resolveAncestorMessages(graph, reasoningNodesByAgent['agent-2'].id);
      assert.equal(msgs.length, 2);
      assert.equal(msgs[0].content, promptNode.data.content);
      assert.equal(msgs[1].content, 'Verified!');
    } finally {
      mockServer.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
