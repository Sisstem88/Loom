import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';
import { writeWorkspaceFile } from './workspace.mjs';

export const DEFAULT_SWARM_SANDBOX_DIR = path.join(DATA_DIR, 'swarm-sandboxes');

const SKIPPED_SNAPSHOT_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'dist']);
const MAX_SNAPSHOT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 1000;
const MAX_RETAINED_SANDBOX_TURNS = 20;

const BOARD_TOOL_ALIASES = new Map([
  ['message_board_post', 'post'],
  ['message_board.post', 'post'],
  ['post', 'post'],
  ['message_board_read', 'read'],
  ['message_board.read', 'read'],
  ['read', 'read'],
  ['message_board_wait', 'wait'],
  ['message_board.wait', 'wait'],
  ['wait', 'wait'],
]);

function sanitiseIdSegment(value, label = 'ID') {
  const clean = String(value || '').trim();
  if (!clean || !/^[a-zA-Z0-9_-]{1,64}$/.test(clean)) {
    throw new Error(`Invalid ${label}: "${clean}".`);
  }
  return clean;
}

/**
 * Shared asynchronous message board for a single swarm turn.
 * Implements post, read, and wait primitives with deadlock detection.
 */
export class SwarmMessageBoard {
  constructor({ agentIds = [], onPost = null } = {}) {
    this.agentIds = [...agentIds];
    this.activeAgents = new Set(agentIds);
    this.waitingAgents = new Set();
    this.lastReadSeq = new Map();
    this.postedAgents = new Set();
    this.messages = [];
    this.seq = 0;
    this.onPost = onPost;
    this.waiters = new Set();
  }

  /** Post a message from an agent and wake any waiting peers. */
  post(agentId, text) {
    const cleanText = String(text ?? '').trim();
    if (!cleanText) {
      throw new Error('Message board post cannot be empty.');
    }
    const entry = {
      seq: ++this.seq,
      agentId,
      text: cleanText.slice(0, 8000),
      timestamp: Date.now(),
    };
    this.messages.push(entry);
    this.postedAgents.add(agentId);
    this.onPost?.(entry);
    this.#notifyAll('new_message');
    return {
      ok: true,
      posted: entry,
      totalMessages: this.messages.length,
    };
  }

  /** Read messages from the board, optionally filtering to unread or after a sequence number. */
  read(agentId, { unread = false, sinceSeq = null } = {}) {
    const afterSeq =
      sinceSeq !== null && sinceSeq !== undefined && Number.isFinite(Number(sinceSeq))
        ? Number(sinceSeq)
        : unread
          ? this.lastReadSeq.get(agentId) || 0
          : 0;

    const matching = this.messages.filter((m) => m.seq > afterSeq);
    this.lastReadSeq.set(agentId, this.seq);
    return {
      messages: matching,
      latestSeq: this.seq,
      unreadCount: 0,
    };
  }

  /** Wait until a peer posts a new message, all peers become idle/finished, or timeout expires. */
  async wait(agentId, { timeoutSeconds = 15, signal = null } = {}) {
    const lastSeen = this.lastReadSeq.get(agentId) || 0;
    if (this.seq > lastSeen) {
      const unreadResult = this.read(agentId, { unread: true });
      return { ...unreadResult, wokeReason: 'unread_available' };
    }

    const otherActive = [...this.activeAgents].filter((id) => id !== agentId);
    if (otherActive.length === 0) {
      return { messages: [], latestSeq: this.seq, wokeReason: 'all_peers_finished' };
    }

    const clampedMs = Math.min(30000, Math.max(500, (Number(timeoutSeconds) || 15) * 1000));
    this.waitingAgents.add(agentId);

    // Prevent deadlock if all remaining active peers are simultaneously blocked in wait()
    const nonWaitingPeers = otherActive.filter((id) => !this.waitingAgents.has(id));
    if (nonWaitingPeers.length === 0) {
      this.waitingAgents.delete(agentId);
      this.#notifyAll('all_peers_waiting');
      return { messages: [], latestSeq: this.seq, wokeReason: 'all_peers_waiting' };
    }

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(onNotify);
        this.waitingAgents.delete(agentId);
        if (signal) signal.removeEventListener('abort', onAbort);
        const result = this.read(agentId, { unread: true });
        resolve({ ...result, wokeReason: reason });
      };

      const onNotify = (reason) => finish(reason);
      const onAbort = () => finish('aborted');
      const timer = setTimeout(() => finish('timeout'), clampedMs);

      this.waiters.add(onNotify);
      if (signal) {
        if (signal.aborted) {
          finish('aborted');
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /** Mark an agent as finished and wake peers if no active non-waiting peers remain. */
  markFinished(agentId) {
    this.activeAgents.delete(agentId);
    this.waitingAgents.delete(agentId);
    const activeNonWaiting = [...this.activeAgents].filter((id) => !this.waitingAgents.has(id));
    if (this.activeAgents.size === 0 || activeNonWaiting.length === 0) {
      this.#notifyAll('all_peers_finished');
    }
  }

  #notifyAll(reason) {
    for (const cb of [...this.waiters]) {
      cb(reason);
    }
  }
}

/** Return OpenAI function tool schemas for the shared swarm message board. */
export function getSwarmBoardToolSchemas() {
  return [
    {
      type: 'function',
      function: {
        name: 'message_board_post',
        description: "Post a concise plan, finding, verification result, or conclusion to the team's shared message board.",
        parameters: {
          type: 'object',
          properties: {
            message: {
              type: 'string',
              description: 'Message text to publish to all teammates on the board.',
            },
          },
          required: ['message'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'message_board_read',
        description: 'Read messages posted by teammates on the shared message board.',
        parameters: {
          type: 'object',
          properties: {
            unread: {
              type: 'boolean',
              description: 'If true, only return messages posted since your last read.',
            },
            since_seq: {
              type: 'integer',
              description: 'Optional sequence number; return messages with seq > since_seq.',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'message_board_wait',
        description: 'Wait until a teammate posts a new message on the board or the timeout expires.',
        parameters: {
          type: 'object',
          properties: {
            timeout_seconds: {
              type: 'integer',
              description: 'Maximum seconds to wait (1-30, default 15).',
            },
          },
        },
      },
    },
  ];
}

export function isSwarmBoardToolName(name) {
  return BOARD_TOOL_ALIASES.has(String(name || '').trim());
}

/** Execute a shared message board tool call on behalf of a specific agent. */
export async function executeSwarmBoardTool(board, agentId, toolName, args = {}, { signal = null } = {}) {
  const action = BOARD_TOOL_ALIASES.get(String(toolName || '').trim());
  if (!action) {
    throw new Error(`Unknown swarm board tool: ${toolName}`);
  }
  if (action === 'post') {
    return board.post(agentId, args?.message ?? args?.text ?? args?.content ?? '');
  }
  if (action === 'read') {
    return board.read(agentId, {
      unread: Boolean(args?.unread),
      sinceSeq: args?.since_seq ?? args?.sinceSeq ?? null,
    });
  }
  return await board.wait(agentId, {
    timeoutSeconds: args?.timeout_seconds ?? args?.timeoutSeconds ?? 15,
    signal,
  });
}

/** Build the SmolSwarm-style collaboration prompt section for an individual worker. */
export function buildSwarmSystemPromptSection({ agentId, agentCount, sandboxPath }) {
  return [
    `## Multi-Agent Swarm Mode (${agentId} of ${agentCount})`,
    `You are **${agentId}**, collaborating as an equal teammate with ${agentCount - 1} peer agent(s) on a shared message board.`,
    `Your workspace tools operate inside your own isolated sandbox copy at "${sandboxPath}" so you can read, edit, and run commands freely without colliding with teammates.`,
    '',
    'Team collaboration protocol:',
    '1. Read the shared board first with `message_board_read`. If you have not posted yet, post a concise one-line plan with `message_board_post` before deep execution.',
    '2. Implement and verify your solution in your sandbox using your workspace/shell tools, then post concrete findings, test results, or disagreements to the board.',
    '3. Before accepting a teammate\'s claim or code change, verify it independently (or state "not checked"). Keep your own position unless a teammate identifies a specific, verifiable error.',
    '4. Wait briefly with `message_board_wait` if you need peer feedback, and post a brief final summary to the board before ending your turn.',
  ].join('\n');
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function collectRegularWorkspaceFiles(rootDir) {
  const realRoot = await fs.realpath(rootDir);
  const files = [];
  let totalBytes = 0;

  async function walk(curDir) {
    if (files.length >= MAX_SNAPSHOT_FILES) return;
    const entries = await fs.readdir(curDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.length >= MAX_SNAPSHOT_FILES) break;
      if (SKIPPED_SNAPSHOT_DIRS.has(entry.name) || entry.name === '.DS_Store') continue;

      const fullPath = path.join(curDir, entry.name);
      const st = await fs.lstat(fullPath).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;

      if (st.isDirectory()) {
        await walk(fullPath);
      } else if (st.isFile()) {
        if (st.size > MAX_SNAPSHOT_FILE_BYTES) continue;
        if (totalBytes + st.size > MAX_SNAPSHOT_TOTAL_BYTES) continue;
        const realFile = await fs.realpath(fullPath).catch(() => null);
        if (!realFile || (!realFile.startsWith(realRoot + path.sep) && realFile !== realRoot)) continue;

        const rel = path.relative(realRoot, fullPath);
        totalBytes += st.size;
        files.push({ rel, fullPath, size: st.size });
      }
    }
  }

  await walk(realRoot);
  return files;
}

async function pruneOldSandboxTurns(sandboxBaseDir) {
  try {
    const entries = await fs.readdir(sandboxBaseDir, { withFileTypes: true });
    const dirs = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(sandboxBaseDir, entry.name);
      const st = await fs.stat(full).catch(() => null);
      if (st) dirs.push({ full, mtimeMs: st.mtimeMs });
    }
    if (dirs.length <= MAX_RETAINED_SANDBOX_TURNS) return;
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of dirs.slice(MAX_RETAINED_SANDBOX_TURNS)) {
      await fs.rm(old.full, { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Create isolated sandbox copies of the workspace for each swarm agent and persist the baseline manifest.
 */
export async function createAgentSandboxes({
  turnId,
  agentIds,
  workspaceRoot,
  sandboxBaseDir = DEFAULT_SWARM_SANDBOX_DIR,
}) {
  const cleanTurnId = sanitiseIdSegment(turnId, 'turnId');
  const turnDir = path.join(sandboxBaseDir, cleanTurnId);
  await fs.mkdir(turnDir, { recursive: true });
  void pruneOldSandboxTurns(sandboxBaseDir);

  const resolvedWorkspace = path.resolve(workspaceRoot);
  const sourceFiles = await collectRegularWorkspaceFiles(resolvedWorkspace);
  const baseline = {};

  const loaded = await Promise.all(
    sourceFiles.map(async (f) => {
      const buf = await fs.readFile(f.fullPath);
      baseline[f.rel] = { size: buf.length, sha256: sha256Buffer(buf) };
      return { rel: f.rel, buf };
    })
  );

  await fs.writeFile(path.join(turnDir, 'baseline.json'), JSON.stringify(baseline, null, 2), 'utf8');

  const sandboxes = new Map();
  for (const rawId of agentIds) {
    const agentId = sanitiseIdSegment(rawId, 'agentId');
    const agentDir = path.join(turnDir, agentId);
    await fs.mkdir(agentDir, { recursive: true });
    for (const file of loaded) {
      const dest = path.join(agentDir, file.rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, file.buf);
    }
    sandboxes.set(agentId, agentDir);
  }

  return { turnDir, baseline, sandboxes };
}

/** Compute added, modified, and deleted file paths inside an agent sandbox relative to baseline. */
export async function computeSandboxDiff(baseline, sandboxDir) {
  const currentFiles = await collectRegularWorkspaceFiles(sandboxDir);
  const currentMap = new Map();

  for (const f of currentFiles) {
    const buf = await fs.readFile(f.fullPath);
    currentMap.set(f.rel, { size: buf.length, sha256: sha256Buffer(buf) });
  }

  const added = [];
  const modified = [];
  const deleted = [];

  for (const [rel, meta] of currentMap.entries()) {
    const base = baseline?.[rel];
    if (!base) added.push(rel);
    else if (base.sha256 !== meta.sha256) modified.push(rel);
  }

  for (const rel of Object.keys(baseline || {})) {
    if (!currentMap.has(rel)) deleted.push(rel);
  }

  const changedFiles = [
    ...added.map((p) => ({ path: p, status: 'added' })),
    ...modified.map((p) => ({ path: p, status: 'modified' })),
    ...deleted.map((p) => ({ path: p, status: 'deleted' })),
  ];

  return { added, modified, deleted, changedFiles };
}

/**
 * Apply an agent's sandbox changes back into the user's primary workspace root safely.
 */
export async function applyAgentSandboxToWorkspace({
  turnId,
  agentId,
  workspaceRoot,
  sandboxBaseDir = DEFAULT_SWARM_SANDBOX_DIR,
}) {
  const cleanTurnId = sanitiseIdSegment(turnId, 'turnId');
  const cleanAgentId = sanitiseIdSegment(agentId, 'agentId');
  const turnDir = path.join(sandboxBaseDir, cleanTurnId);
  const agentDir = path.join(turnDir, cleanAgentId);
  const baselinePath = path.join(turnDir, 'baseline.json');

  const baselineRaw = await fs.readFile(baselinePath, 'utf8').catch(() => null);
  if (!baselineRaw) {
    throw new Error(`Swarm sandbox "${cleanTurnId}" was not found or has expired.`);
  }
  const baseline = JSON.parse(baselineRaw);
  const diff = await computeSandboxDiff(baseline, agentDir);

  const appliedFiles = [];
  for (const rel of [...diff.added, ...diff.modified]) {
    const srcPath = path.join(agentDir, rel);
    const content = await fs.readFile(srcPath, 'utf8');
    const saved = await writeWorkspaceFile(workspaceRoot, rel, content);
    appliedFiles.push(saved.path);
  }

  const removedFiles = [];
  const resolvedRoot = path.resolve(workspaceRoot);
  const realRoot = await fs.realpath(resolvedRoot);
  for (const rel of diff.deleted) {
    const target = path.resolve(resolvedRoot, rel);
    if (!target.startsWith(resolvedRoot + path.sep)) continue;
    const realTarget = await fs.realpath(target).catch(() => null);
    if (!realTarget || !realTarget.startsWith(realRoot + path.sep)) continue;
    await fs.unlink(realTarget).catch(() => {});
    removedFiles.push(rel);
  }

  return {
    turnId: cleanTurnId,
    agentId: cleanAgentId,
    appliedFiles,
    removedFiles,
    diff,
  };
}
