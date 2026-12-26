/**
 * The ACP probe's process edges. Hermetic: it spawns `/bin/true` (or a shell
 * that exits immediately), never a real CLI.
 *
 * Regression: the probe writes its handshake into the child's stdin. A CLI that
 * exits first fails that buffered write with EPIPE on the stdin socket, and the
 * daemon has no uncaughtException tolerance — without an `'error'` listener this
 * took down the whole process (restart loop) instead of degrading to the bundled
 * table.
 */
import { describe, expect, it } from 'vitest';

import { probeOmpNativeCommands } from '../src/adapters/cli/omp-native-commands.js';

describe('probeOmpNativeCommands process edges', () => {
  it('rejects instead of crashing when the binary exits before the handshake', async () => {
    await expect(probeOmpNativeCommands({ bin: '/bin/true', timeoutMs: 5_000 }))
      .rejects.toThrow(/exited before advertising|timed out/i);
  });

  it('rejects with the spawn error when the binary does not exist', async () => {
    await expect(probeOmpNativeCommands({ bin: '/nonexistent/omp-catalog-probe', timeoutMs: 5_000 }))
      .rejects.toThrow();
  });
});