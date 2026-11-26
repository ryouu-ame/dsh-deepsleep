# dsh-deepsleep

[English](README.md) | [中文](README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) bundle that lets a long conversation *sleep*: the agent writes what it learned into a compact knowledge/event memory, the conversation is folded into a summary, and the next turn resumes from that summary instead of the full history.

The bundle also tracks how tired the session looks and exposes that state in the session header, so you can decide when a sleep is worth it — or let the plugin decide for you.

> Status: experimental (0.9.x). The fatigue thresholds are still being tuned against real sessions; see [Limitations](#limitations).

## What it adds

- **Live toggle** in the plugin settings: enables automatic sleep decisions for this profile.
- **Per-session `deepsleep` switch** in the session header.
- **`sleep` button**: puts the current session to sleep now.
- **Five metrics** in the session header: `fatigue`, `alert`, `stayUp`, `sanity`, `drowsy`.
- **Sleep prompt**: when the session looks drowsy, a dialog asks whether to sleep now or later (30-minute snooze).
- **Composer freeze** while a sleep is in progress.
- **Archive awareness**: sessions you archive in the workspace stop being candidates for sleep, and are picked up again when you unarchive them.

Everything is driven by the Host plugin; no model calls are made by the plugin itself.

## How a sleep works

1. The composer is blocked and the plugin waits until the agent is idle and no compaction is running.
2. A plugin-sourced user message asks the agent to write its memory under `.deepsleep/<sessionId>/`:
   - `kk/` — knowledge set: topic `.txt` files plus a `kk.json` index;
   - `nk/` — event set: one JSON file per event.
3. The agent ends with a `[deepsleep memory]` summary. The plugin appends that summary as a user message with a replacement range, so the long history collapses into the summary.
4. A second plugin-sourced message tells the agent to resume from the summary and the knowledge files, then the session is released and the fatigue counters reset.

Failures are logged and the sleep is retried; nothing is deleted from the original history by the plugin.

## Metrics

| Metric | Meaning |
| --- | --- |
| `fatigue` | Accumulates from net context compaction. Higher means the session has already been folded several times. |
| `alert` | Leaky integrator of token growth per turn; decays while the session is idle. Higher means the agent is still actively gaining context. |
| `stayUp` | Increases late at night (local hour before 07:00), making sleep more likely. |
| `sanity` | Combined score derived from fatigue and alert. When it falls below its boundary, the plugin starts considering sleep; with the context near full it forces one. |
| `drowsy` | Fatigue plus `stayUp` relative to `alert`. Crossing its boundary triggers the sleep prompt. |

The bars are normalized for display; the raw values are kept in the plugin state.

`fatigue` also counts folds that DSH never reports. When a proxy rewrites a request (some routes compress the prompt before forwarding), the plugin compares the route it recorded at request time against the provider's reported prompt size on the response. A drop of at least 1024 tokens *and* at least 3% of the expected pressure, with no native compaction in flight, is treated as a compaction; smaller gaps are ignored so tokenizer and cache-count noise does not inflate the counter.

## Archived sessions

The plugin follows the workspace's own session archive, so archiving a conversation does not require touching the per-session switch.

- Archiving moves the id from `activeSessions` to `archivedSessions`; unarchiving moves it back, so the per-session switch is already on when the session returns.
- Archived sessions are skipped by the sleep tick, the sleep prompt, the sleep queue, and the header metrics.
- Their KRD state (fatigue and friends) is kept, so a restored session resumes where it left off rather than starting from zero.
- Config writes are serialized, so a fast archive → unarchive pair cannot apply the second change against the first change's stale arrays.
- Archive and restore are driven by the `workspace/session-archived` and `workspace/session-unarchiving` events. If an event is missed (for example while the plugin was disabled), the periodic prune pass reconciles both arrays against the workspace registry.

Archiving is not a rollback: a session that already slept stays summarized, and unarchiving does not undo the fold.

## Install

Requires a DSH build that supports bundle Web plugins (`dsh.client`) and the `conversation.session.header.actions` slot.

### From a local checkout (works today)

```bash
git clone https://github.com/<ryouu-ame>/dsh-deepsleep.git
```

1. Open DSH → **Plugins** → **Add plugin**.
2. Select the cloned folder (the folder that contains `package.json`).
3. Enable the `dsh-deepsleep` row.
4. Open a new session; the header controls appear.

The repository root *is* the package root; do not point at a subdirectory.

### From npm

Not published yet. If it is published later, the same **Add plugin** entry accepts the package name.

## Use

- Turn on the **live** toggle in the plugin settings to allow automatic sleep decisions. Leave it off to sleep only when you press the button.
- Use the per-session `deepsleep` switch to opt a single conversation in or out.
- Press `sleep` to run the workflow immediately. The session stays frozen until it finishes.
- Expand the metrics frame to see the five raw values; hover the bars for the same information.

## Configuration

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `live` | boolean | `false` | Enables the automatic sleep tick. When off, sleep is manual only. |
| `activeSessions` | string[] | `[]` | Session ids with the per-session `deepsleep` switch on. Managed by the header switch. |
| `archivedSessions` | string[] | `[]` | Session ids archived in the workspace. Managed by the archive events; do not edit by hand. |

## Where data lives

- **Memory**: `<session working directory>/.deepsleep/<sessionId>/kk/` and `.../nk/`.
- **Plugin state**: `$DSH_HOME/plugin-data/dsh-deepsleep/krd/state.json`.
- **Trace log**: `.debug.log` next to `index.js` (currently written unconditionally).

Forgetting is probabilistic: event files older than 30 days may be deleted, and the `kk.json` index is pruned above ~256 keys. The `.txt` knowledge files are kept when their index entry is pruned, so a later entry with the same name can extend the old content.

## Privacy

The plugin makes no network requests and has no telemetry. Its prompts and memory files stay on your machine. Sleeping *does* rewrite the visible conversation into a summary — keep that in mind for sessions you want to keep verbatim. Archiving such a session stops future sleeps (see [Archived sessions](#archived-sessions)), but it does not restore a history that was already folded.

## Limitations

- Web client only (`dsh.client.platform: "web"`).
- A sleep waits for the agent to be idle and for compaction to finish; a busy session is not interrupted.
- Sleeping costs one extra agent turn to write memory and one short turn to resume.
- The forgetting and fatigue rules are heuristics with hard-coded boundaries (`SANITY_BOUNDARY` and `DROWSY_BOUNDARY` are still marked TODO in `index.js`).
- Archive tracking depends on the workspace registry and its archive events. On a build that exposes neither, the plugin falls back to the old behaviour and archived sessions are simply not distinguished.
- `.debug.log` grows next to the installed package until you delete it.

## Uninstall

1. Disable the `dsh-deepsleep` row in **Plugins**, then remove the bundle.
2. Delete the `.deepsleep/` directories you no longer want.
3. Delete `$DSH_HOME/plugin-data/dsh-deepsleep/` and the package's `.debug.log`.

## Development

No build step: `index.js` and `client.js` are loaded as-is.

```
index.js            Host plugin: workflow, state, metrics, forgetting
client.js           Web plugin: header controls, metrics, dialogs
src/utils.js        state helpers and metric formulas
cordis.patch.yml    inserts the plugin row
.data/logic.json    prompts used for sleep and resume
icon.svg            plugin icon
locale/             display metadata for Plugin Manager
```

After editing, reinstall the bundle (or restart DSH) and verify in a new session.

## License

[MIT](LICENSE)
