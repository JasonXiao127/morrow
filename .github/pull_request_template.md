## Summary

<!-- What changed and why. -->

## Verification

- [ ] `pnpm build` passes
- [ ] `pnpm typecheck` passes
- [ ] `pnpm test` passes
- [ ] `pnpm drill:restore` passes
- [ ] No secrets, tokens, backup files, or personal task data are included

## Independent review

If this PR changes UI behavior and test expectations together, a reviewer who
did not author the change must review it, and the PR description must explain
why the test expectations changed. CI cannot enforce reviewer identity, so
reviewers check this directly.

- [ ] Not a combined UI-behavior and test-expectation change, or an independent
      reviewer who did not author this change reviewed it and the PR
      description explains why test expectations changed
