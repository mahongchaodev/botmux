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
    'printf \'{"jsonrpc":"2.0","id":1,"result":{"agentInfo":{"version":"0.0.0-epipe"}}}\\n\'',
    'exec 0<&-',
    'sleep 5',
    '',
  ].join('\n'));
  chmodSync(path, 0o755);
  return path;
}

describe('probeOmpNativeCommands process edges', () => {
  it('survives a CLI that closes stdin mid-handshake', async () => {
    // Without a stdin 'error' listener this rejects the whole process.
    await expect(probeOmpNativeCommands({ bin: epipeBin(), timeoutMs: 8_000 }))
      .rejects.toThrow(/exited before advertising|timed out/i);
  });

  it('rejects instead of crashing when the binary exits before the handshake', async () => {
    await expect(probeOmpNativeCommands({ bin: '/bin/true', timeoutMs: 5_000 }))
      .rejects.toThrow(/exited before advertising|timed out|EPIPE/i);
  });

  it('rejects with the spawn error when the binary does not exist', async () => {
    await expect(probeOmpNativeCommands({ bin: join(dir, 'missing-omp'), timeoutMs: 5_000 }))
      .rejects.toThrow();
  });
});