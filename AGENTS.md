# Agents

- Run `npm run check` before every push and fix what it finds. `npm run format` first. While working, check only your part: `npm run lint -- <path>`, `npm test -- <path>`, `npm run typecheck`, `npm run deadcode`.
- Screenshots are never taller than a desktop monitor (1080 px); clip anything taller.
- Behaviours are covered by integration tests, nothing else: service and view on the mock (`onMock`, `both`), the plugin's RPC (`index.server`), a system's CLI fake for what only that system does, client actions against a fake RPC server (no rendering). A test checks what someone can notice through those running pieces: what a view, prompt or request shows, what survives a restart, what is or isn't sent. It doesn't call internal functions or restate the code: no saved internals, private calls or arguments, query text, copied tables or output, exact call counts (load limits only [GH-01], as "no more than N"), and no exports kept only for tests.
