import fs from 'node:fs/promises';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { readMcpConfig, readSettings, writeMcpConfig } from './config.mjs';

function sanitisePart(str) {
  return String(str || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function buildSpawnEnv(extraEnv = {}) {
  const home = os.homedir();
  const basePath = `${home}/.local/share/mise/shims:${home}/.local/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`;
  return {
    ...process.env,
    PATH: basePath,
    ...extraEnv,
  };
}

const STARTUP_RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];

class McpManager {
  constructor() {
    // Map<serverName, { client, transport, tools, status, error }>
    this.connections = new Map();
    // Map<exposedToolName, { serverName, toolName }>
    this.toolIndex = new Map();
    this.retryTimer = null;
    this.retryAttempt = 0;
  }

  clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  async scheduleRetryIfNeeded() {
    this.clearRetryTimer();
    if (this.retryAttempt >= STARTUP_RETRY_DELAYS_MS.length) return;

    const cfg = await readMcpConfig();
    const pending = Object.entries(cfg.mcpServers)
      .filter(([name, serverCfg]) => {
        if (!serverCfg?.enabled) return false;
        const status = this.connections.get(name)?.status;
        return status !== 'connected' && status !== 'connecting';
      })
      .map(([name]) => name);

    if (pending.length === 0) {
      this.retryAttempt = 0;
      return;
    }

    const delayMs = STARTUP_RETRY_DELAYS_MS[this.retryAttempt++];
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryFailedEnabled().catch(() => {});
    }, delayMs);
    this.retryTimer.unref?.();
  }

  async retryFailedEnabled() {
    const cfg = await readMcpConfig();
    const toRetry = Object.entries(cfg.mcpServers)
      .filter(([name, serverCfg]) => {
        if (!serverCfg?.enabled) return false;
        const status = this.connections.get(name)?.status;
        return status !== 'connected' && status !== 'connecting';
      })
      .map(([name]) => name);

    if (toRetry.length === 0) {
      this.retryAttempt = 0;
      return;
    }

    await Promise.allSettled(toRetry.map((name) => this.connectServer(name)));
    await this.scheduleRetryIfNeeded();
  }

  async initEnabledOnStartup() {
    this.clearRetryTimer();
    this.retryAttempt = 0;
    const cfg = await readMcpConfig();
    const enabledNames = Object.entries(cfg.mcpServers)
      .filter(([, serverCfg]) => Boolean(serverCfg?.enabled))
      .map(([name]) => name);

    if (enabledNames.length === 0) return;

    await Promise.allSettled(enabledNames.map((name) => this.connectServer(name)));
    await this.scheduleRetryIfNeeded();
  }

  rebuildToolIndex() {
    this.toolIndex.clear();
    for (const [serverName, state] of this.connections.entries()) {
      if (state.status !== 'connected') continue;
      for (const tool of state.tools) {
        const exposed = `mcp__${sanitisePart(serverName)}__${sanitisePart(tool.name)}`;
        this.toolIndex.set(exposed, { serverName, toolName: tool.name, tool });
      }
    }
  }

  async connectServer(name) {
    const cfg = await readMcpConfig();
    const serverCfg = cfg.mcpServers[name];
    if (!serverCfg) throw new Error(`MCP server "${name}" not found.`);

    await this.disconnectServer(name);

    this.connections.set(name, {
      client: null,
      transport: null,
      tools: [],
      status: 'connecting',
      error: null,
    });

    const client = new Client({ name: 'loom', version: '1.0.1' });
    let transport;
    let connectTimer = null;

    try {
      if (serverCfg.url) {
        const url = new URL(serverCfg.url);
        const requestInit =
          serverCfg.headers && typeof serverCfg.headers === 'object'
            ? { headers: serverCfg.headers }
            : undefined;
        if (serverCfg.type === 'sse') {
          transport = new SSEClientTransport(url, requestInit ? { requestInit } : undefined);
        } else {
          transport = new StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined);
        }
      } else if (serverCfg.command) {
        const settings = await readSettings();
        const candidateCwd = serverCfg.cwd || settings.workspaceRoot || '';
        let cwd;
        if (candidateCwd) {
          const st = await fs.stat(candidateCwd).catch(() => null);
          if (st?.isDirectory()) cwd = candidateCwd;
        }
        transport = new StdioClientTransport({
          command: serverCfg.command,
          args: Array.isArray(serverCfg.args) ? serverCfg.args : [],
          env: buildSpawnEnv(serverCfg.env || {}),
          ...(cwd ? { cwd } : {}),
        });
      } else {
        throw new Error('MCP server must define either "command" (stdio) or "url" (HTTP/SSE).');
      }

      const isPackageRunner =
        typeof serverCfg.command === 'string' && /(?:^|\/)(npx|uvx)$/.test(serverCfg.command.trim());
      const connectTimeoutMs =
        Number.isFinite(Number(serverCfg.timeoutMs)) && Number(serverCfg.timeoutMs) >= 1000
          ? Number(serverCfg.timeoutMs)
          : isPackageRunner
            ? 45000
            : 20000;

      const timeoutPromise = new Promise((_, reject) => {
        connectTimer = setTimeout(
          () => reject(new Error(`MCP connection timed out after ${Math.round(connectTimeoutMs / 1000)}s.`)),
          connectTimeoutMs
        );
        connectTimer.unref?.();
      });

      await Promise.race([client.connect(transport), timeoutPromise]);
      const listResult = await Promise.race([client.listTools(), timeoutPromise]);
      const tools = Array.isArray(listResult?.tools) ? listResult.tools : [];

      this.connections.set(name, {
        client,
        transport,
        tools,
        status: 'connected',
        error: null,
      });
      this.rebuildToolIndex();
      return this.connections.get(name);
    } catch (err) {
      try {
        await transport?.close?.();
      } catch {
        // Ignore cleanup errors
      }
      this.connections.set(name, {
        client: null,
        transport: null,
        tools: [],
        status: 'error',
        error: err?.message || String(err),
      });
      this.rebuildToolIndex();
      throw err;
    } finally {
      if (connectTimer) {
        clearTimeout(connectTimer);
      }
    }
  }

  async disconnectServer(name) {
    const existing = this.connections.get(name);
    if (existing) {
      try {
        await existing.client?.close?.();
      } catch {
        // Ignore close errors
      }
      try {
        await existing.transport?.close?.();
      } catch {
        // Ignore transport close errors
      }
      this.connections.delete(name);
      this.rebuildToolIndex();
    }
  }

  async listServersWithStatus() {
    const cfg = await readMcpConfig();
    const list = [];
    for (const [name, serverCfg] of Object.entries(cfg.mcpServers)) {
      const conn = this.connections.get(name);
      list.push({
        name,
        description: serverCfg.description || '',
        enabled: Boolean(serverCfg.enabled),
        command: serverCfg.command || '',
        args: Array.isArray(serverCfg.args) ? serverCfg.args : [],
        env: serverCfg.env || {},
        url: serverCfg.url || '',
        type: serverCfg.type || (serverCfg.url ? 'http' : 'stdio'),
        status: conn ? conn.status : serverCfg.enabled ? 'disconnected' : 'disabled',
        error: conn?.error || null,
        tools: (conn?.tools || []).map((t) => ({
          name: t.name,
          exposedName: `mcp__${sanitisePart(name)}__${sanitisePart(t.name)}`,
          description: t.description || '',
        })),
      });
    }
    return { servers: list, raw: cfg };
  }

  async toggleServer(name, enabled) {
    const cfg = await readMcpConfig();
    if (!cfg.mcpServers[name]) throw new Error(`MCP server "${name}" not found.`);
    cfg.mcpServers[name].enabled = Boolean(enabled);
    await writeMcpConfig(cfg);
    if (enabled) {
      await this.connectServer(name).catch(() => {});
    } else {
      await this.disconnectServer(name);
    }
    return await this.listServersWithStatus();
  }

  async upsertServer(name, serverCfg) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Server name is required.');
    const cfg = await readMcpConfig();
    const wasEnabled = serverCfg.enabled ?? cfg.mcpServers[cleanName]?.enabled ?? true;
    const entry = { enabled: Boolean(wasEnabled) };
    if (serverCfg.description) {
      entry.description = String(serverCfg.description).trim();
    } else if (cfg.mcpServers[cleanName]?.description) {
      entry.description = cfg.mcpServers[cleanName].description;
    }
    if (serverCfg.url) {
      entry.url = String(serverCfg.url).trim();
      if (serverCfg.type) entry.type = serverCfg.type;
      if (serverCfg.headers && typeof serverCfg.headers === 'object' && Object.keys(serverCfg.headers).length > 0) {
        entry.headers = serverCfg.headers;
      }
    } else {
      if (!serverCfg.command) throw new Error('Command or URL is required.');
      entry.command = String(serverCfg.command).trim();
      entry.args = Array.isArray(serverCfg.args) ? serverCfg.args : [];
      if (serverCfg.cwd && String(serverCfg.cwd).trim()) {
        entry.cwd = String(serverCfg.cwd).trim();
      }
      if (serverCfg.env && Object.keys(serverCfg.env).length > 0) {
        entry.env = serverCfg.env;
      }
    }
    if (Number.isFinite(Number(serverCfg.timeoutMs)) && Number(serverCfg.timeoutMs) >= 1000) {
      entry.timeoutMs = Number(serverCfg.timeoutMs);
    }
    cfg.mcpServers[cleanName] = entry;
    await writeMcpConfig(cfg);

    if (entry.enabled) {
      await this.connectServer(cleanName).catch(() => {});
    } else {
      await this.disconnectServer(cleanName);
    }
    return await this.listServersWithStatus();
  }

  async deleteServer(name) {
    await this.disconnectServer(name);
    const cfg = await readMcpConfig();
    delete cfg.mcpServers[name];
    await writeMcpConfig(cfg);
    return await this.listServersWithStatus();
  }

  async replaceRawConfig(rawConfig) {
    if (!rawConfig || typeof rawConfig.mcpServers !== 'object' || Array.isArray(rawConfig.mcpServers)) {
      throw new Error('Config JSON must contain an "mcpServers" object.');
    }
    for (const name of Array.from(this.connections.keys())) {
      await this.disconnectServer(name);
    }
    await writeMcpConfig(rawConfig);
    await this.initEnabledOnStartup();
    return await this.listServersWithStatus();
  }

  getEnabledOpenAITools(allowedServers = null) {
    const allowedSet = Array.isArray(allowedServers) ? new Set(allowedServers) : null;
    const tools = [];
    for (const [exposedName, entry] of this.toolIndex.entries()) {
      if (allowedSet && !allowedSet.has(entry.serverName)) continue;
      const schema = entry.tool.inputSchema || { type: 'object', properties: {} };
      tools.push({
        type: 'function',
        function: {
          name: exposedName,
          description: `[MCP:${entry.serverName}] ${entry.tool.description || entry.toolName}`,
          parameters: schema,
        },
      });
    }
    return tools;
  }

  hasTool(exposedName) {
    return this.toolIndex.has(exposedName);
  }

  async callTool(exposedName, args, { timeoutMs = 30000, signal } = {}) {
    const entry = this.toolIndex.get(exposedName);
    if (!entry) throw new Error(`MCP tool "${exposedName}" is not connected.`);
    const conn = this.connections.get(entry.serverName);
    if (!conn || conn.status !== 'connected' || !conn.client) {
      throw new Error(`MCP server "${entry.serverName}" is not connected.`);
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('MCP tool call aborted.');
    }

    const controller = new AbortController();
    let timer = null;
    const onAbort = () => {
      controller.abort(signal.reason);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const guardPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`MCP tool "${exposedName}" timed out after ${Math.round(timeoutMs / 1000)}s.`);
        controller.abort(err);
        reject(err);
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        signal.addEventListener(
          'abort',
          () => reject(signal.reason instanceof Error ? signal.reason : new Error('MCP tool call aborted.')),
          { once: true }
        );
      }
    });

    try {
      const callPromise = conn.client.callTool(
        {
          name: entry.toolName,
          arguments: args || {},
        },
        undefined,
        { signal: controller.signal, timeout: timeoutMs }
      );
      return await Promise.race([callPromise, guardPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async reconnect(name) {
    const cfg = await readMcpConfig();
    if (name) {
      const serverCfg = cfg.mcpServers[name];
      if (!serverCfg) throw new Error(`MCP server "${name}" not found.`);
      if (!serverCfg.enabled) {
        serverCfg.enabled = true;
        await writeMcpConfig(cfg);
      }
      await this.connectServer(name).catch(() => {});
    } else {
      const targets = Object.entries(cfg.mcpServers)
        .filter(([srvName, serverCfg]) => {
          if (!serverCfg?.enabled) return false;
          return this.connections.get(srvName)?.status !== 'connected';
        })
        .map(([srvName]) => srvName);
      await Promise.allSettled(targets.map((srvName) => this.connectServer(srvName)));
    }
    return await this.listServersWithStatus();
  }

  async shutdownAll() {
    this.clearRetryTimer();
    for (const name of Array.from(this.connections.keys())) {
      await this.disconnectServer(name);
    }
  }
}

export const mcpManager = new McpManager();
