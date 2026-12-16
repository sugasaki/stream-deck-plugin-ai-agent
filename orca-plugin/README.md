# Stream Deck Bridge (Orca plugin)

Pushes Claude Code and Codex task status changes from [Orca](https://github.com/stablyai/orca) to the Stream Deck plugin in this repository, on `127.0.0.1:37654/orca/push`.

- Listens to Orca's `agent.status.changed` event (capability `agent:read` only).
- Sends only `{ v, type: "status", paneKey, state, receivedAt }` per change, plus `{ v, type: "hello" }` every 30 seconds.
- Never sends conversation text, prompts, tool input or output, titles, or paths.
- Shows a `Stream Deck` status bar item: green while the Stream Deck plugin is reachable, yellow when it is not. Having a status bar item also keeps the worker running.

See the "Orca integration" section of the repository [README](../README.md) for installation and how the Stream Deck plugin uses these pushes.

## Development

```sh
ORCA=/Applications/Orca.app/Contents/Resources/bin/orca
$ORCA plugin types .        # writes .orca/types (git-ignored)
$ORCA plugin validate . --json
$ORCA plugin test .
```

`src/bridge.ts` has no Orca dependency and is also covered by `npm test` at the repository root.
