# Working on contextmon

contextmon names no other plugin, no host, no user, no forge and no home path, in code, tests, texts and docs.

## Checks

The tools and test runner require Python 3.11+. Run from the repository root:

```sh
bash tools/test.sh
tsc --noEmit -p plugin/tsconfig.json
```

Use TypeScript 5.9.3. Claude Code writes the generated mod types to `plugin/.claude-plugin/types/` when it loads the mod. The types are not tracked; copy that directory from a loaded checkout into a new one before type checking.

The test runner uses its own temporary `CLAUDE_CONFIG_DIR`, not the user's configuration.

CI (`checks / checks`, `.gitea/workflows/checks.yaml`) runs both checks on every PR, on the CLI version the workflow pins, with tsc 5.9.3. A PR from a fork fails before either check, but a PR can change that guard in the workflow itself: configure the repository not to run workflows for fork PRs, which is the real boundary. CI runs on PRs only, so tag only a merge commit whose PR passed `checks / checks`. To move the pin, put that version's `claude` and `claude-code.d.ts` in the forge's generic package registry, then change `CLAUDE_VERSION` and the 2 digests in the workflow.

## Ship

1. Bump `version` in `plugin/.claude-plugin/plugin.json` and open a PR.
2. Merge after `checks / checks` passes. On a forge that does not run the workflow, confirm both checks locally first.
3. Tag the merge commit `v<version>`, and move the branch `release` to that commit. Then run `tools/release-check.sh`: it exits 0 when the tag, plugin.json, release and a local `origin/release`, if one exists, agree. With no local `release` branch, it checks `origin/release`. A machine whose marketplace entry follows `release` takes the version at its next marketplace update.
4. Push `main` and the new tag to the public copy at every release. A machine whose marketplace follows the public copy gets the version only that way.
