/**
 * The ACP probe's process edges. Hermetic and fast: every case spawns a tiny
 * shell fixture (or a missing path), never a real CLI.
 *
 * Regression: the probe writes its handshake into the child's stdin. A CLI that
 * closes stdin before the next request line fails that write with EPIPE on the
 * stdin socket, and without an `'error'` listener Node turns it into an
 * uncaughtException — the daemon's fatal guard then exits the process (restart
 * loop) instead of degrading to the bundled table.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { probeOmpNativeCommands } from '../src/adapters/cli/omp-native-commands.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-probe-fixture-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A bin that answers `initialize`, then closes its stdin read end and stays
 *  alive: the probe's next write (`session/new`) deterministically hits EPIPE,
 *  which is exactly the window that used to kill the daemon. */
function epipeBin(): string {
  const path = join(dir, 'epipe-omp');
  writeFileSync(path, [
    '#!/bin/sh',
    // Close the read end FIRST: the probe's very next write (`session/new`,
    // sent after this initialize response) then always hits a closed pipe —
    // no race with the parent's event loop.
    'exec 0<&-',
    'printf \'{"jsonrpc":"2.0","id":1,"result":{"agentInfo":{"version":"0.0.0-epipe"}}}\\n\'',
    'sleep 5',
    '',
  ].join('\n'));
  chmodSync(path, 0o755);
  return path;
}

/** A bin that speaks just enough ACP: answer `initialize`, then advertise a
 *  catalog once `session/new` arrives. Proves the success path — the only real
 *  source of catalog data — including field paths, version capture and dedupe. */
function catalogBin(): string {
  const path = join(dir, 'catalog-omp');
  writeFileSync(path, [
    '#!/bin/sh',
    'read -r _init',
    'printf \'{"jsonrpc":"2.0","id":1,"result":{"agentInfo":{"version":"9.9.9"}}}\\n\'',
    'read -r _new',
    'printf \'{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"/Alpha","description":"first"},{"name":"alpha"},{"name":"skill:demo"}]}}}\\n\'',
    'sleep 1',
    '',
  ].join('\n'));
  chmodSync(path, 0o755);
  return path;
}

/** A bin that answers nothing until it has read TWO request lines: only a
 *  pipelining client gets past this. The probe must send `session/new` after
 *  `initialize` is answered, so it times out here. */
function serialOnlyBin(): string {
  const path = join(dir, 'serial-omp');
  writeFileSync(path, [
    '#!/bin/sh',
    'read -r _first',
    'read -r _second',
    'printf \'{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"too-early"}]}}}\\n\'',
    'sleep 1',
    '',
  ].join('\n'));
  chmodSync(path, 0o755);
  return path;
}

describe('probeOmpNativeCommands process edges', () => {
  it('survives a CLI that closes stdin mid-handshake', async () => {
    // Without a stdin 'error' listener the EPIPE is an uncaught exception that
    // takes the runner down; with it, the probe degrades to a clean rejection.
    await expect(probeOmpNativeCommands({ bin: epipeBin(), timeoutMs: 8_000 }))
      .rejects.toThrow(/exited before advertising its command catalog/);
  });

  it('rejects instead of crashing when the binary exits before the handshake', async () => {
    await expect(probeOmpNativeCommands({ bin: '/bin/true', timeoutMs: 5_000 }))
      .rejects.toThrow(/exited before advertising|timed out|EPIPE/i);
  });

  it('rejects with the spawn error when the binary does not exist', async () => {
    await expect(probeOmpNativeCommands({ bin: join(dir, 'missing-omp'), timeoutMs: 5_000 }))
      .rejects.toThrow();
  });

  it('returns the advertised catalog and the self-reported version', async () => {
    const result = await probeOmpNativeCommands({ bin: catalogBin(), timeoutMs: 8_000 });
    expect(result.version).toBe('9.9.9');
    // Names are trimmed, de-slashed, lowercased and deduped at parse time; the
    // `/` shape and daemon-shadow rules apply later in the passthrough layer.
    expect(result.commands.map(c => c.name)).toEqual(['alpha', 'skill:demo']);
    expect(result.commands[0]).toMatchObject({ description: 'first' });
  });

  it('does not pipeline session/new before initialize is answered', async () => {
    // A pipelining client satisfies this fixture; a serial one times out.
    await expect(probeOmpNativeCommands({ bin: serialOnlyBin(), timeoutMs: 2_000 }))
      .rejects.toThrow(/timed out after 2000ms/);
  });
});