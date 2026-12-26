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
 * Cost is one short-lived process (a few seconds on a cold shell: login-shell
 * resolution + CLI startup; no model request, no session file). Callers cache
 * per CLI+binary+env slot and only re-probe on staleness.
 *
 * Never blocks the event loop: the binary is resolved asynchronously and the
 * handshake is one round-trip at a time. A CLI that dies before answering
 * degrades to the bundled table — it must never surface as an uncaught error.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_CLI_VERSION_LENGTH, MAX_SLASH_COMMAND_LENGTH } from '../../core/passthrough-commands.js';
import { resolveCommandAsync } from './registry.js';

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
    // Bounded like `description`/`inputHint`: an over-long name still satisfies
    // the `/`-shape rule and would bloat the cache, the routing set and the card.
    if (!name || name.length > MAX_SLASH_COMMAND_LENGTH || seen.has(name)) continue;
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
  /** Bot `cliPathOverride` or a bare name; resolved like the adapter resolves
   *  it (login/interactive shell PATH), not from the daemon's own PATH. */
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  // A daemon started from pm2/systemd has a minimal PATH, while sessions are
  // spawned through the adapter, which resolves the CLI in a login shell
  // (`createOhMyPiAdapter`). Resolve the same way, or the probe fails on hosts
  // where the CLI works and silently degrades to the static table.
  //
  // Asynchronously: this probe is reached from the inbound-message path
  // (`readNativeCommandCatalog` → `scheduleRefresh`), and the synchronous
  // resolve is a login/interactive shell probe — it would freeze the daemon's
  // event loop (every chat) for as long as those shells take.
  const { resolved: bin } = await resolveCommandAsync(options.bin?.trim() || 'omp', {
    ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
  });
  // Everything resource-holding stays inside the try: a synchronous `spawn`
  // throw (invalid byte in the override) must not leak the probe directory.
  let probeDir: string | undefined;
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    probeDir = mkdtempSync(join(tmpdir(), 'botmux-omp-catalog-'));
    child = spawn(bin, ['--session-dir', probeDir, 'acp'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, ...(options.env ?? {}) },
    });
    const proc = child;
    let timedOut = false;
    let spawnError: Error | undefined;
    proc.on('error', err => { spawnError = err; });
    // The CLI can exit before consuming the handshake (renamed/removed `acp`
    // subcommand after an update, broken config): the buffered write then fails
    // with EPIPE on the stdin socket. Without a listener Node turns that into an
    // uncaughtException and the daemon's fatal guard exits the process, so a
    // broken CLI would restart-loop. The failure is reported via exit/EOF below.
    proc.stdin?.on('error', () => undefined);
    // Killing the child on timeout ends its stdout, which ends the async
    // iteration below — no racing promise needed.
    timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    const write = (message: unknown) => {
      try { proc.stdin?.write(`${JSON.stringify(message)}\n`); } catch { /* stdin closed */ }
    };
    let version: string | undefined;
    let commands: NativeSlashCommandSpec[] = [];
    let sessionRequested = false;
    const startSession = () => {
      if (sessionRequested) return;
      sessionRequested = true;
      write({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: probeDir, mcpServers: [] } });
    };
    write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    if (proc.stdout) {
      for await (const message of readJsonLines(proc.stdout)) {
        // One round-trip at a time, like every other ACP client in this repo:
        // `session/new` only goes out once `initialize` has been answered.
        if (!sessionRequested) {
          if (message.id !== 1) continue;
          const agentInfo = asRecord(asRecord(message.result)?.agentInfo);
          // Bounded where it enters the model: the card renders it, and the live
          // probe result reaches the card before any cache read.
          if (typeof agentInfo?.version === 'string' && agentInfo.version.length <= MAX_CLI_VERSION_LENGTH) {
            version = agentInfo.version;
          }
          startSession();
          continue;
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
    try { child?.kill('SIGKILL'); } catch { /* already gone */ }
    if (probeDir) {
      try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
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
