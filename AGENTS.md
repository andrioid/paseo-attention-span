# Agents

- Run `npm run check` before every push and fix what it finds. `npm run format` first. While working, check only your part: `npm run lint -- <path>`, `npm test -- <path>`, `npm run typecheck`, `npm run deadcode`.
- Screenshots are never taller than a desktop monitor (1080 px); clip anything taller.
- Tests check behavior someone can notice, through what production calls: what a view, prompt or request shows, what survives a restart, what is or isn't sent. They don't restate the code: no asserting saved internals, private calls or arguments, exact call counts or copied output. Counting requests is for load limits only [GH-01], as "no more than".
