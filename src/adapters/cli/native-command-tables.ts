/**
 * CLI-native slash-command tables — the **static, pure** half of the native
 * passthrough feature (no I/O, no child_process, importable from hot paths).
 *
 * Two kinds of data live here per CLI id:
 *
 *  - `commands`: a fallback catalog used before (or instead of) a live probe.
 *    It only ever widens the effective passthrough set; an unknown-but-real
 *    command costs at most one `unknown command` reply from the CLI, while a
 *    missing one silently turns a native command into model prompt text.
 *  - `local`: commands the CLI answers **without any model request** (settings
 *    toggles, panels, listings). Sending those as passthrough must not arm a
 *    reply card that waits for an assistant transcript that will never arrive
 *    (`noAnswerRequired` + idle-edge settlement). Keep this list deliberately
 *    conservative: a model-invoking command wrongly listed here loses its
 *    reply; a local command wrongly omitted only strands a card until the
 *    failed-turn sweep.
 *
 * The live catalog (`native-commands.ts`) is authoritative when present; this
 * table is the fallback and the local-classification source of truth.
 */

export interface NativeCommandFallback {
  /** Command names WITHOUT the leading `/`. */
  readonly commands: readonly string[];
  /** Subset of {@link commands} answered locally (no model turn). */
  readonly local: readonly string[];
  /** Subset of {@link local} whose payload is the *output* (listing / panel).
   *  The CLI paints it in its own TUI, so IM gets nothing unless we say so;
   *  these get a one-line "output stays in the terminal" notice. Toggles and
   *  settings commands stay out — a notice there would be pure noise. */
  readonly outputs: readonly string[];
}

/**
 * oh-my-pi (`cliId: 'oh-my-pi'`). Names mirror `omp` 19.6.1's ACP
 * `available_commands_update` minus `/skill:*` (skills are machine-specific and
 * only ever come from the live probe). Refresh with:
 *   `omp acp` → initialize → session/new → read available_commands_update.
 */
const OH_MY_PI_COMMANDS: readonly string[] = [
  'security', 'model', 'switch', 'fast', 'ultrafast', 'slow', 'skillful',
  'extended-context', 'computer', 'ratchet', 'prewalk', 'modelpreset', 'sampling',
  'effort', 'advisor', 'export', 'trace', 'dump', 'share', 'browser', 'todo',
  'session', 'jobs', 'usage', 'stats', 'perf', 'changelog', 'tools', 'context',
  'mcp', 'commit', 'ssh', 'fresh', 'compact', 'shake', 'handoff', 'pin', 'unpin',
  'retry', 'memory', 'rename', 'move', 'wt', 'add-dir', 'remove-dir', 'dirs',
  'marketplace', 'plugins', 'reload-plugins', 'force', 'forget-approvals',
  'autoresearch', 'green', 'review', 'annotate', 'init',
];

/**
 * **Only** the oh-my-pi-specific additions to `LOCAL_CLI_COMMANDS`
 * (`core/passthrough-commands.ts`), which already covers `/model` `/fast`
 * `/effort` `/advisor` `/export` `/context` `/usage` `/plugins` for every CLI —
 * listing them again here would be dead weight.
 *
 * Deliberately excludes `/compact` `/shake` `/handoff` `/commit` `/review`
 * `/init` `/security` `/ratchet` `/autoresearch` `/force` `/rename` (title
 * generation calls the model) and `/retry` — each can emit an assistant turn.
 */
const OH_MY_PI_LOCAL_COMMANDS: readonly string[] = [
  'switch', 'ultrafast', 'slow', 'sampling', 'modelpreset', 'skillful',
  'extended-context', 'computer', 'prewalk', 'browser', 'dump', 'trace', 'stats',
  'perf', 'changelog', 'tools', 'todo', 'jobs', 'session', 'pin', 'unpin', 'dirs',
  'add-dir', 'remove-dir', 'reload-plugins', 'fresh', 'forget-approvals', 'share',
  'marketplace', 'ssh',
];

/** Payload commands (see {@link NativeCommandFallback.outputs}), plus the ones
 *  `LOCAL_CLI_COMMANDS` already covers for every CLI: verified in `omp` 19.6.1
 *  that `/share` `/dump` answer through `output()` panels, and the rest follow
 *  the same "Show …" contract. */
const OH_MY_PI_OUTPUT_COMMANDS: readonly string[] = [
  'todo', 'jobs', 'stats', 'perf', 'tools', 'changelog', 'session', 'dirs',
  'export', 'dump', 'trace', 'share', 'usage', 'context',
];

export const NATIVE_COMMAND_TABLES: Readonly<Record<string, NativeCommandFallback>> = {
  'oh-my-pi': { commands: OH_MY_PI_COMMANDS, local: OH_MY_PI_LOCAL_COMMANDS, outputs: OH_MY_PI_OUTPUT_COMMANDS },
};

/** `table.local` → Set, built once: the classifier sits on the per-message path. */
const LOCAL_SETS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(NATIVE_COMMAND_TABLES).map(([cliId, table]) => [cliId, new Set(table.local)]),
);

const OUTPUT_SETS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(NATIVE_COMMAND_TABLES).map(([cliId, table]) => [cliId, new Set(table.outputs)]),
);

/** Static fallback command names (no `/` prefix) for a CLI, or `undefined`. */
export function nativeCommandFallback(cliId: string | undefined): readonly string[] | undefined {
  return cliId ? NATIVE_COMMAND_TABLES[cliId]?.commands : undefined;
}

/** Commands a CLI answers locally (no model turn). Undefined for unknown CLIs. */
export function nativeCommandLocalSet(cliId: string | undefined): ReadonlySet<string> | undefined {
  return cliId ? LOCAL_SETS.get(cliId) : undefined;
}

/** `table.outputs` → Set, built once; undefined for unknown CLIs. */
export function nativeCommandOutputSet(cliId: string | undefined): ReadonlySet<string> | undefined {
  return cliId ? OUTPUT_SETS.get(cliId) : undefined;
}