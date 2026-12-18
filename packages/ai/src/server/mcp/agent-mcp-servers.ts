/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/server/src/mcp/AgentMcpServers.ts
 *
 * Read-only discovery of MCP servers configured in Claude, Codex, Cursor, OpenCode,
 * and `magpie` in PATH (#1701). Never mutates third-party config files.
 */
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  McpServerTransportSchema,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type AgentMcpServers,
  type LocalAgentDriver,
  type McpServerTransport,
} from '@memoflow/ai-contracts';

export interface FoundMcpServer {
  readonly name: string;
  readonly transport?: McpServerTransport;
  readonly unsupported?: 'sse';
  readonly valuesToEnter: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly project?: string;
}

const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === 'string' ? value : undefined);

function variables(record: unknown, valuesToEnter: Array<string>, label = (name: string) => name) {
  if (!isRecord(record)) return [];
  return Object.entries(record).flatMap(([name, value]) => {
    if (typeof value !== 'string') return [];
    if (value === '' || REFERENCE.test(value)) return [{ name, value, sensitive: false }];
    valuesToEnter.push(label(name));
    return [{ name, value: '', sensitive: true }];
  });
}

function found(
  name: string,
  transport: unknown,
  rest: Omit<FoundMcpServer, 'name' | 'transport'>,
): FoundMcpServer | undefined {
  if (rest.unsupported !== undefined) return { name, ...rest };
  const parsed = McpServerTransportSchema.safeParse(transport);
  return parsed.success ? { name, transport: parsed.data, ...rest } : undefined;
}

function stripJsonc(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/gu, '$1');
}

function parseJsoncSafe(text: string): unknown {
  try {
    return JSON.parse(stripJsonc(text));
  } catch {
    return undefined;
  }
}

const JSON_ENTRY_KEYS = new Set([
  'type',
  'command',
  'args',
  'env',
  'url',
  'serverUrl',
  'httpUrl',
  'headers',
  'disabled',
  'enabled',
]);

function jsonEntry(name: string, entry: unknown, project?: string): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const valuesToEnter: Array<string> = [];
  const dropped = Object.keys(entry).filter((key) => !JSON_ENTRY_KEYS.has(key));
  const disabled = 'enabled' in entry ? entry.enabled === false : entry.disabled === true;
  const common = {
    valuesToEnter,
    dropped,
    disabled,
    ...(project === undefined ? {} : { project }),
  };
  const command = stringOf(entry.command);
  if (command !== undefined) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === 'string')
      : [];
    return found(
      name,
      { type: 'stdio', command, args, env: variables(entry.env, valuesToEnter) },
      common,
    );
  }
  const url = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  if (url === undefined) return undefined;
  if (entry.type === 'sse') return found(name, undefined, { ...common, unsupported: 'sse' });
  if (entry.type === 'ws') return undefined;
  const headers = variables(entry.headers, valuesToEnter, (header) => `${header} header`);
  return found(name, { type: 'http', url, headers }, common);
}

function jsonServers(servers: unknown, project?: string): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(([name, entry]) => jsonEntry(name, entry, project) ?? []);
}

export function parseClaudeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file = parseJsoncSafe(text);
  if (!isRecord(file)) return [];
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : [];
  return [
    ...jsonServers(file.mcpServers),
    ...projects.flatMap(([folder, project]) =>
      isRecord(project) ? jsonServers(project.mcpServers, folder) : [],
    ),
  ];
}

export function parseOpenCodeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file = parseJsoncSafe(text);
  if (!isRecord(file)) return [];
  const mcp = isRecord(file.mcp) ? file.mcp : undefined;
  if (!mcp) return [];
  const results: FoundMcpServer[] = [];
  for (const [name, entry] of Object.entries(mcp)) {
    if (!isRecord(entry)) continue;
    const valuesToEnter: string[] = [];
    const disabled = entry.enabled === false;
    if (entry.type === 'local' && Array.isArray(entry.command) && entry.command.length > 0) {
      const [cmd, ...args] = entry.command.filter((v): v is string => typeof v === 'string');
      if (cmd) {
        const res = found(
          name,
          { type: 'stdio', command: cmd, args, env: variables(entry.environment, valuesToEnter) },
          { valuesToEnter, dropped: [], disabled },
        );
        if (res) results.push(res);
      }
    } else if (entry.type === 'remote' && typeof entry.url === 'string') {
      const res = found(
        name,
        {
          type: 'http',
          url: entry.url,
          headers: variables(entry.headers, valuesToEnter, (h) => `${h} header`),
        },
        { valuesToEnter, dropped: [], disabled },
      );
      if (res) results.push(res);
    }
  }
  return results;
}

/** Lightweight TOML parser for Codex `[mcp_servers.<name>]` sections. */
export function parseCodexToml(text: string): ReadonlyArray<FoundMcpServer> {
  const servers: Record<string, Record<string, unknown>> = {};
  let currentServer: string | null = null;
  let currentSub: string | null = null;

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, '').trim();
    if (!line) continue;
    const headerMatch = /^\[([^\]]+)\]$/u.exec(line);
    if (headerMatch) {
      const section = headerMatch[1]!.trim();
      const parts = section.split('.').map((p) => p.replace(/^["']|["']$/gu, ''));
      if (parts[0] === 'mcp_servers' && parts[1]) {
        currentServer = parts[1];
        currentSub = parts[2] ?? null;
        servers[currentServer] ??= {};
        if (currentSub) servers[currentServer]![currentSub] ??= {};
      } else {
        currentServer = null;
        currentSub = null;
      }
      continue;
    }
    if (!currentServer) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line
      .slice(0, eq)
      .trim()
      .replace(/^["']|["']$/gu, '');
    const rawVal = line.slice(eq + 1).trim();
    let val: unknown = rawVal;
    if (rawVal === 'true') val = true;
    else if (rawVal === 'false') val = false;
    else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      val = parseJsoncSafe(rawVal) ?? [];
    } else if (
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
    ) {
      val = rawVal.slice(1, -1);
    }
    if (currentSub) {
      (servers[currentServer]![currentSub] as Record<string, unknown>)[key] = val;
    } else {
      servers[currentServer]![key] = val;
    }
  }

  return Object.entries(servers).flatMap(([name, entry]) => {
    const valuesToEnter: string[] = [];
    const disabled = entry.enabled === false;
    const command = stringOf(entry.command);
    if (command !== undefined) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === 'string')
        : [];
      const res = found(
        name,
        { type: 'stdio', command, args, env: variables(entry.env, valuesToEnter) },
        { valuesToEnter, dropped: [], disabled },
      );
      return res ? [res] : [];
    }
    const url = stringOf(entry.url);
    if (url !== undefined) {
      const res = found(
        name,
        {
          type: 'http',
          url,
          headers: variables(entry.http_headers, valuesToEnter, (h) => `${h} header`),
        },
        { valuesToEnter, dropped: [], disabled },
      );
      return res ? [res] : [];
    }
    return [];
  });
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function findExecutableInPath(bin: string): Promise<boolean> {
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, `${bin}${ext}`);
      try {
        await access(full, constants.X_OK);
        return true;
      } catch {
        // continue
      }
    }
  }
  return false;
}

function tilde(filePath: string, homeDir: string): string {
  return filePath.startsWith(homeDir) ? `~${filePath.slice(homeDir.length)}` : filePath;
}

export async function discoverAgentMcpServers(): Promise<AgentMcpServers> {
  const home = os.homedir();
  const candidates: Array<{
    agent: string;
    driver: LocalAgentDriver;
    file: string;
    items: ReadonlyArray<FoundMcpServer>;
  }> = [];

  const claudeText = await readIfExists(path.join(home, '.claude.json'));
  if (claudeText) {
    candidates.push({
      agent: 'Claude',
      driver: 'claude',
      file: tilde(path.join(home, '.claude.json'), home),
      items: parseClaudeJson(claudeText),
    });
  }

  const codexPath = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  const codexText = await readIfExists(codexPath);
  if (codexText) {
    candidates.push({
      agent: 'Codex',
      driver: 'codex',
      file: tilde(codexPath, home),
      items: parseCodexToml(codexText),
    });
  }

  const cursorPath = path.join(home, '.cursor', 'mcp.json');
  const cursorText = await readIfExists(cursorPath);
  if (cursorText) {
    const parsed = parseJsoncSafe(cursorText);
    const items = isRecord(parsed) ? jsonServers(parsed.mcpServers) : [];
    candidates.push({
      agent: 'Cursor',
      driver: 'custom-acp',
      file: tilde(cursorPath, home),
      items,
    });
  }

  const opencodePath = path.join(home, '.config', 'opencode', 'opencode.json');
  const opencodeText =
    (await readIfExists(opencodePath)) ??
    (await readIfExists(path.join(home, '.config', 'opencode', 'opencode.jsonc')));
  if (opencodeText) {
    candidates.push({
      agent: 'OpenCode',
      driver: 'opencode',
      file: tilde(opencodePath, home),
      items: parseOpenCodeJson(opencodeText),
    });
  }

  // Magpie in PATH (#1701): generate an ordinary stdio candidate, never a memory-specific provider.
  if (await findExecutableInPath('magpie')) {
    candidates.push({
      agent: 'PATH',
      driver: 'custom-acp',
      file: 'PATH',
      items: [
        {
          name: 'magpie',
          transport: { type: 'stdio', command: 'magpie', args: ['mcp', 'memory'], env: [] },
          valuesToEnter: [],
          dropped: [],
          disabled: false,
        },
      ],
    });
  }

  // Deduplicate by transport fingerprint, keeping all sources.
  const merged = new Map<string, AgentMcpServer>();
  for (const group of candidates) {
    for (const item of group.items) {
      const source: AgentMcpServerSource = {
        agent: group.agent,
        driver: group.driver,
        file: group.file,
        ...(item.project ? { project: item.project } : {}),
        ...(item.disabled ? { disabled: true } : {}),
      };
      const key = item.transport ? JSON.stringify([item.name, item.transport]) : `sse:${item.name}`;
      const existing = merged.get(key);
      if (existing) {
        existing.sources.push(source);
      } else {
        merged.set(key, {
          name: item.name,
          ...(item.transport ? { transport: item.transport } : {}),
          ...(item.unsupported ? { unsupported: item.unsupported } : {}),
          valuesToEnter: [...item.valuesToEnter],
          dropped: [...item.dropped],
          sources: [source],
        });
      }
    }
  }

  return { servers: [...merged.values()] };
}
