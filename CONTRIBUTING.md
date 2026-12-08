# Contributing

One npm workspace per plugin in `plugins/<name>/`. Linting, formatting, dead code, tests and the `requirements-yaml` skill are shared and run from the root; each plugin keeps its own `CONTRIBUTING.md` for what's particular to it, like previews.

## Check

Run everything from the repository root:

```bash
npm ci
npm run check   # everything below, stopping at the first failure

npm run requirements   # each plugin's requirements.yaml
npm run lint           # oxlint; warnings fail too. One file or folder: npm run lint -- plugins/attention-span/client/sheet.tsx
npm run lint:fix       # oxlint's safe fixes; takes paths too. Typecheck after, as a fix can be wrong
npm run format         # oxfmt, at 200 columns, over the TypeScript and scripts; format:check only looks. Both take paths
npm run deadcode       # knip: unused files, exports and dependencies, over every workspace
npm run typecheck      # each workspace against its own tsconfig.json
npm test               # One part: npm test -- plugins/attention-span/server/classify
```

Pull requests run the same check in GitHub Actions.

An exception to a lint rule is a disable comment with its reason.

`git blame` skips the commit that formatted everything once you run `git config blame.ignoreRevsFile .git-blame-ignore-revs`; GitHub does so by itself.

## Release

Run the Release workflow in GitHub Actions on `main`, pick the plugin, and pick patch or minor. It runs `npm run check`, publishes that plugin's package to npm with the next version after its latest `<plugin>@<version>` tag, then pushes the new tag and a GitHub Release with generated notes. It never commits, so `version` in each `package.json` stays a placeholder.

npm trusts the workflow through trusted publishing, so there is no npm token. Each package's trusted publisher on npmjs.com (Settings → Trusted publishing) names user `andrioid`, repository `paseo-plugins` and workflow `release.yml`. A trusted publisher can't be edited: to change one, delete it and add it again, and release within 2 days, as an unused one expires. npm checks it only when publishing, so a mismatch shows up as `ENEEDAUTH` there.

## A new plugin

1. Make `plugins/<name>/` with its own `package.json` (name `@andrioid/paseo-<name>`, `repository` with `"directory": "plugins/<name>"`, `typecheck` and, if it has one, `requirements` scripts), `paseo-plugin.json`, `tsconfig.json` extending `../../tsconfig.base.json`, and `LICENSE`. Add it to `knip.json` under `workspaces` with its entries, to the `plugin` choices in `.github/workflows/release.yml`, and to the table in `README.md`. Run `npm install` at the root.
2. npm only accepts a trusted publisher for a package that exists, so publish the first version from your machine, from `plugins/<name>/`: `npm version 0.1.0 --no-git-tag-version`, `npm publish --access public`, then undo the version change. Tag that commit `<name>@0.1.0` and push the tag, so the workflow continues from it.
3. On npmjs.com, add the package's trusted publisher as above. Then, under Settings → Publishing access, pick "Require two-factor authentication and disallow tokens"; the workflow still publishes.

The first version has no provenance; every release from the workflow does.

## Code shared between plugins

Not yet. Paseo builds a plugin's client code itself and lets it import only the modules Paseo provides, so shared code can't be an ordinary package dependency. When two plugins first need the same code, it goes in `packages/<name>/` and is copied into each plugin that uses it, with the check failing on a stale copy.
