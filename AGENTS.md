# Agents

- This repository holds several Paseo plugins, each in `plugins/<name>/`, with its own `AGENTS.md`: read it before changing that plugin. Code two plugins share lives in `packages/<name>/` once there is some.
- Run `npm run check` from the repository root before every push and fix what it finds. `npm run format` first. While working, check only your part, also from the root: `npm run lint -- <path>`, `npm test -- <path>`, `npm run typecheck`, `npm run deadcode`.
