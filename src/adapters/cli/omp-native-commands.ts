/**
 * oh-my-pi native slash-command probe (ACP).
 *
 * `omp` exposes its TUI slash-command surface over the Agent Client Protocol:
 * after `initialize` + `session/new`, the server pushes a `session/update`
 * notification whose `update.sessionUpdate` is `available_commands_update` and
 * whose `availableCommands` array is the exact command catalog the TUI would
 * accept (names, descriptions, input hints, and one `skill:<name>` entry per
 * discoverable skill). That is the only reliable machine-readable source — the
 * TUI `/help` panel is screen text, and a bundled table drifts with every
 * `omp update`.
 *
 * Cost is one short-lived process (~1–2 s, no model request, no session file);
 * callers cache per binary version and only re-probe on staleness.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface NativeSlashCommandSpec {
  /** Name WITHOUT the leading `/` (e.g. `compact`, `skill:lark-cli`). */
  readonly name: string;
  readonly description?: string;
  /** Argument hint advertised by the CLI, e.g. `[on|off|status]`. */
  readonly inputHint?: string;
}

const DEFAULT_PROBE_TIMEOUT_MS = 30_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/**
 * Parse an `availableCommands` array into catalog entries. Tolerant by design:
 * unknown fields ignored, malformed entries dropped, `/`-prefixed (and
 * case-variant) names normalized to the bare lowercase name.
 */
export function parseNativeCommandCatalog(payload: unknown): NativeSlashCommandSpec[] {
  if (!Array.isArray(payload)) return [];
  const seen = new Set<string>();
  const commands: NativeSlashCommandSpec[] = [];
  for (const raw of payload) {
    const record = asRecord(raw);
    if (!record) continue;
    const name = (typeof record.name === 'string' ? record.name.trim() : '').replace(/^\//, '').toLowerCase();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof record.description === 'string' && record.description.trim()
      ? record.description.trim().slice(0, 200)
      : undefined;
    const input = asRecord(record.input);
    const inputHint = typeof input?.hint === 'string' && input.hint.trim()
      ? input.hint.trim().slice(0, 120)
      : undefined;
    commands.push({
      name,
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    });
  }
  return commands;
}

export interface OmpCommandProbeOptions {
  /** Resolved `omp` binary; defaults to `omp` on PATH. */
  bin?: string;
  /** Effective bot/session env (profile, provider keys). Merged over process.env. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * Spawn `omp acp` and read the advertised slash-command catalog. Rejects when
 * the binary is missing, the protocol never advertises commands, or the probe
 * times out — callers fall back to `native-command-tables.ts`.
 */
export async function probeOmpNativeCommands(
  options: OmpCommandProbeOptions = {},
): Promise<{ commands: NativeSlashCommandSpec[]; version?: string }> {
  const bin = options.bin?.trim() || 'omp';
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probeDir = mkdtempSync(join(tmpdir(), 'botmux-omp-catalog-'));
  const child = spawn(bin, ['--session-dir', probeDir, 'acp'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, ...(options.env ?? {}) },
  });
  let timedOut = false;
  let spawnError: Error | undefined;
  child.on('error', err => { spawnError = err; });
  // Killing the child on timeout ends its stdout, which ends the async
  // iteration below — no racing promise needed.
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }, timeoutMs);
  const write = (message: unknown) => {
    try { child.stdin?.write(`${JSON.stringify(message)}\n`); } catch { /* stdin closed */ }
  };

  try {
    write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    write({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: probeDir, mcpServers: [] } });
    let version: string | undefined;
    let commands: NativeSlashCommandSpec[] = [];
    if (child.stdout) {
      for await (const message of readJsonLines(child.stdout)) {
        if (message.id === 1) {
          const agentInfo = asRecord(asRecord(message.result)?.agentInfo);
          if (typeof agentInfo?.version === 'string') version = agentInfo.version;
        }
        const update = asRecord(asRecord(message.params)?.update);
        if (update?.sessionUpdate !== 'available_commands_update') continue;
        commands = parseNativeCommandCatalog(update.availableCommands);
        if (commands.length > 0) break;
      }
    }
    if (commands.length > 0) return { commands, ...(version ? { version } : {}) };
    if (spawnError) throw spawnError;
    throw new Error(timedOut
      ? `omp acp catalog probe timed out after ${timeoutMs}ms`
      : 'omp acp exited before advertising its command catalog');
  } finally {
    clearTimeout(timer);
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Newline-delimited JSON-RPC objects from a child's stdout. */
async function* readJsonLines(stream: NodeJS.ReadableStream): AsyncGenerator<Record<string, unknown>> {
  let buffered = '';
  for await (const chunk of stream) {
    buffered += chunk.toString();
    for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        const record = asRecord(parsed);
        if (record) yield record;
      } catch {
        /* non-JSON noise on stdout — ignore */
      }
    }
  }
}
