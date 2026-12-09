<!-- Before opening a PR, review CONTRIBUTING.md and AGENTS.md (invariants, isolated tests, and docs sync). -->

## Change

Describe the user-visible problem, root cause, and resulting behavior.

## Verification

List the checks you ran (for example `npm run check`, isolated `npm test`, `npm run build`, `npm run check:release`, or `npm run smoke`).

## Checks

- [ ] Scoped to one fix or capability, with no `package.json` version bump.
- [ ] For bug fixes, included the observed failure, `agy` version, and a real reproduction or regression test.
- [ ] `npm run check`, isolated `npm test`, and `npm run check:release` pass with a clean diff.
- [ ] Updated `docs/FEATURES.md` and `docs/REVIEW.md` if behavior, approvals, or subprocesses changed.
- [ ] Reviewed staged files, diff, and any screenshots for credentials, emails, private paths, logs, and session data.
