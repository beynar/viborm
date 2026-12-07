# Releasing VibORM

This is the maintainer runbook for the public `viborm` npm package. The
release unit is one tarball built from protected `main`. The `Release` GitHub
Actions workflow reuses successful CI for the exact protected-main commit,
builds that tarball once, tests those exact bytes, publishes
them through npm trusted publishing, verifies the registry copy, and then
creates the matching immutable GitHub release.

Do not publish from a workstation, create a release tag by hand, or publish a
different build after the release artifact has passed its gates.

## One-time repository setup

### npm

The package already exists on npm, so it can use trusted publishing.

1. Enable two-factor authentication on the maintainer account.
2. Open the `viborm` package on npm, then open **Settings → Trusted
   Publisher**.
3. Select **GitHub Actions** and enter:
   - organization or user: `beynar`;
   - repository: `viborm`;
   - workflow filename: `release.yml`;
   - environment: `npm-production`;
   - allowed actions: enable direct `npm publish`. npm always allows
     `npm stage publish`; that permission cannot be disabled.
4. Do not create an `NPM_TOKEN` repository secret. The publish job obtains one
   short-lived credential through GitHub OIDC.
5. Run the first release-candidate rehearsal and verify its provenance on npm.
6. Return to **Settings → Publishing access** and select **Require two-factor
   authentication and disallow tokens**. Revoke any old automation tokens.

The workflow filename and environment must match the npm settings exactly.
npm supports up to ten trusted-publisher configurations per package. See npm's
[trusted publishing guide](https://docs.npmjs.com/trusted-publishers/).

The current release contract performs the human approval in the protected
GitHub environment and then publishes directly. npm
[staged publishing](https://docs.npmjs.com/staged-publishing/) is a valid
stronger alternative, but it is not a second supported path. Adopting it means
changing the workflow to `npm stage publish`, changing the trusted publisher to
allow stage publishing only, and requiring a maintainer to approve every stage
with 2FA. Change those three facts together.

### npm: @viborm/studio

`@viborm/studio` is released by the same run, at the same version, from the
same commit. Before its first release:

1. Create the npm organization `viborm` (the `@viborm` scope) and add the
   maintainer account to it.
2. Give `@viborm/studio` the same trusted publisher as `viborm`: GitHub
   Actions, `beynar`/`viborm`, workflow `release.yml`, environment
   `npm-production`. If npm offers the setting only once the package exists,
   publish the release run's own tested tarball once (the
   `viborm-studio-release` artifact of a run that stopped at approval,
   `npm publish viborm-studio-X.Y.Z.tgz --access public` with 2FA), then add
   the trusted publisher; every later version goes through the workflow.
3. Set **Require two-factor authentication and disallow tokens** on it, as
   on `viborm`.

### GitHub

1. Create an environment named `npm-production`.
2. Restrict it to protected `main` and require a production reviewer. Enable
   **Prevent self-review** only when another maintainer can approve releases;
   otherwise that rule deadlocks a single-maintainer project.
3. Protect `main`: require pull requests and all release-readiness checks, and
   prohibit force pushes and deletion.
4. Add a `v*` tag ruleset that forbids updates and deletion after creation, but
   allows the `Release` workflow to create the initial tag.
5. Enable immutable releases. Once published, an immutable release locks its
   exact tag and assets; see GitHub's
   [immutable releases documentation](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases).
6. Enable private vulnerability reporting so `SECURITY.md` reaches the private
   advisory form rather than a public issue.
7. Keep workflow permissions read-only by default. Only the publication job
   receives `id-token: write`, and only the final release job receives the
   permission needed to create the tag and GitHub release.

These settings are release preconditions, not workflow outputs. In particular,
the workflow token cannot read the repository administration setting that
controls immutable releases. Verify that setting before the first run. The
final verifier refuses a published release that GitHub does not report as
immutable, but that refusal is intentionally not presented as a substitute for
repository setup.

## Prepare a release

Use one release pull request. It must:

- set the package version without creating a local tag;
- update the changelog and release notes;
- make the package metadata, README, website, and `LICENSE` agree;
- contain no uncommitted or generated developer-worktree artifact; and
- pass every required branch check.

The workflow accepts stable `X.Y.Z` versions and `X.Y.Z-rc.N` release
candidates:

| Version | npm distribution tag | GitHub tag |
| --- | --- | --- |
| `X.Y.Z-rc.N` | `next` | `vX.Y.Z-rc.N` |
| `X.Y.Z` | `latest` | `vX.Y.Z` |

The workflow rejects other prerelease spellings. A version already present on
npm is immutable and cannot be reused.

### The studio's half

The release PR also sets `packages/studio/package.json`'s `version` to the
release version and its `viborm` peer range to `~X.Y.Z`;
`scripts/release-studio.mjs` refuses anything else. The run builds the
studio, packs exactly its CLI, its app, its manifest and its notices, and
smoke-tests it against the exact `viborm` tarball (a clean project with a
PGlite config, the studio started as a user starts it). `publish` waits for that proof, so both packages ship or neither does. Under
the single `npm-production` approval, `publish` publishes and verifies `viborm`
first and then publishes `@viborm/studio` within a bounded step budget without
letting a studio failure hold back `viborm` or its GitHub release;
`verify-studio` then verifies the published studio bytes on npm in parallel
with `finalize` without a second approval (or fails terminally if studio
publication failed, so the run never holds the release concurrency lock). To
recover a failed studio publication later—even after `main` has moved on—rerun
the original workflow run (`gh run rerun <run-id>`): once `viborm` is already
on npm with verified SLSA provenance for that commit, `publish` skips the
tip-of-`main` recheck and republishes `@viborm/studio` from the original
release commit with authentic SLSA provenance. A re-run skips a studio version
already on npm with the same bytes and refuses one with other bytes.

## Required release evidence

Source qualification has one owner: the `CI` workflow. `scripts/release-ci.mjs`
accepts its latest push run on `main` for the exact release SHA. While that run
is absent or pending, it also accepts the tree-equivalent pull-request proof:
the one PR merged into `main` as the release commit, whose latest
`pull_request` run on its head branch and SHA passed, where the release commit's
first parent is an ancestor of the head and both commits share one Git tree.
Main only fast-forwards, so the PR run tested that tree. Either proof requires
all fifteen CI jobs to succeed in the run's latest attempt (`RELEASE_CI_JOBS`:
the nine `Local providers` matrix legs count separately); the output's `proof`
field (`push` or `pull-request-tree`, with the PR number and head SHA) names the
one used. A skipped job, an older green attempt, or a green run on another tree
is not sufficient. The release waits for pending CI for up to 120 minutes and
reads a refused PR proof once per wait; a push run whose latest attempt failed
or was cancelled stops it even when a PR proof holds. Recheck the same evidence
after human approval, before publication.

Release does not rerun the source test estate, coverage, or provider jobs.
Coverage is not release evidence: the `Coverage` workflow runs it nightly and
on demand, never on a pull request or a merge, and absolute timing budgets run
nightly in `Performance timings`. Neither blocks a release; a red run there is
fixed forward like any other defect on `main`.
The tarball build and documentation build run in parallel with CI verification;
publication requires all three plus the Node 22.0.0 exact-artifact consumer.
The registry consumer, provenance checks, protected environment, and immutable
GitHub release remain mandatory. Shallow sparse CI checkouts omit the historical
Raptor receipt archive; release checkouts omit architecture evidence. All
executable source and test inputs remain in their respective qualification jobs.

Documentation deployment uses `pnpm --dir docs deploy:cloudflare`. The source
`docs/wrangler.jsonc` owns the existing Worker identity and custom domain;
Blume generates `docs/dist/server/wrangler.json` with the built entry point,
asset binding and request routing. Both deployment and CI's dry run consume
that generated config so Markdown negotiation and redirects reach the Worker.

A provider is a required gate when the public support matrix calls its relevant
surface production-ready. A missing runtime, container, credential, extension,
or executed test count is a failure for a required provider, not a skip.

The release report must distinguish:

- PGlite, SQLite3, and LibSQL local contracts;
- PostgreSQL, postgres.js, and MySQL2 container contracts;
- Bun SQL and Bun SQLite contracts on Bun;
- D1 contracts in the Workers substrate; and
- Neon HTTP and PlanetScale contracts against the hosted service when their
  advertised tier requires that evidence.

A documented preview or conditional provider capability may remain
non-blocking. Its job must still report that it did not execute and the public
support table must state the same limitation. Database-family equivalence is
not proof that a concrete provider ran.

The publication gate requires CI proof of public types and core behavior,
plus release proof of package exports, documentation examples,
CLI execution, the exact Node 22.0.0
and TypeScript 5.9 floors, the tarball allowlist, and the bundle-size budgets
(`pnpm size`: gzip limits on real consumer fixtures, including a D1 Worker and
a `pg` + migrations Worker).
The publish job may consume only the tarball and digest produced by that gate.

## Release candidate sequence

1. Merge the `X.Y.Z-rc.N` release pull request to protected `main`.
2. Open **Actions → Release**, select `main`, and run the workflow.
3. Review the completed evidence and approve the `npm-production` deployment.
4. Wait for registry verification and the immutable `vX.Y.Z-rc.N` GitHub
   release. Do not create either one manually.
5. Install `viborm@next` in fresh consumers and rehearse fresh installation,
   upgrade from the previous stable release, CLI use, push, generate, apply,
   down, reset, tampered estate refusal, and interrupted-generation recovery on
   the declared provider matrix.
6. If a blocker is found, publish the next RC (`X.Y.Z-rc.N+1`). Never replace
   an existing RC.
7. After the final RC has completed the soak and all blockers are closed, merge
   a release pull request for `X.Y.Z` and run the same workflow. Only this
   stable release moves `latest`.

The workflow is complete only after npm reports the expected version, channel,
integrity, and provenance; a clean registry consumer passes; and the matching
GitHub release exists.

## Failure and recovery

### Failure before npm accepts the version

No public release exists. Fix the release branch or workflow, merge a new
commit, and rerun the same version from protected `main`. Do not create a tag or
GitHub release to compensate for a failed workflow.

### npm accepts the version, then verification or GitHub release creation fails

Do not publish again. Rerun the workflow only for the same commit. It must
compare the registry integrity with the tested tarball, refuse any mismatch,
and resume registry verification and GitHub release creation.

### The published package is defective

An npm package name and version cannot be reused, even after unpublishing. The
normal recovery is:

1. move `latest` or `next` back to the last known-good version;
2. deprecate the defective version with a precise replacement message;
3. fix the defect and publish a new patch or release candidate; and
4. record the incident in the replacement release notes.

Use unpublish only for an exceptional security or legal incident and follow
npm's current [unpublish policy](https://docs.npmjs.com/policies/unpublish/).
If a secret was exposed, rotate it first; removing a package cannot recall
downloaded bytes.

### Registry integrity does not match the release artifact

Stop. Do not create the GitHub release, move a distribution tag, or attempt to
overwrite the version. Preserve the workflow evidence and investigate the
artifact boundary as a supply-chain incident.
