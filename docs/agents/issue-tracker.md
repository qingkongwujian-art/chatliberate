# Issue tracker: Git-tracked Markdown documents

**Tracker type:** local Markdown files, versioned directly in this GitHub source repository. Do not create GitHub Issues.

## Locations
- Root: `docs/specs/<feature-slug>/`
- Spec: `docs/specs/<feature-slug>/spec.md`
- Tickets: `docs/specs/<feature-slug>/tickets/<NN>-<slug>.md`
- Research: `docs/research/<topic-slug>.md`
- Every file is committed on a branch in this SAME target code repository, not a separate handoff repository.
- Do not write to `.scratch/` for this project's tracker; this file overrides the upstream default local-markdown path.

## Read and write
- Read spec and all tickets in numerical order. Ticket references are repository-relative paths, optionally a GitHub blob URL.
- Every ticket is a self-contained Markdown file, with a stable numbered name, `**Blocked by:**`, `**Status:**`, and checkable acceptance criteria.
- `Blocked by` contains relative ticket filenames or `None (can start immediately)`; one ticket per file.
- Track status in-place: `ready-for-agent` → `claimed` → `resolved`. Claim before work; resolve only after implementation plus validation. Leave blocked tickets untouched.
- The frontier is the set of unresolved, unclaimed tickets whose blockers are all `resolved`. Independent frontier tickets may be worked in parallel.
- Changes should be committed with meaningful messages; coordinate branch/merge state before changing the same ticket.
- A spec is complete when every ticket is `resolved` and the feature acceptance criteria pass. Record the integration branch and PR URL in spec notes if applicable.
- Close work by committing status updates to the Markdown files. GitHub Issues and issue labels are not involved.
- After a new Agent session starts, fetch/re-read the latest repository contents before deciding what is ready. Do not use stale chat context.

## Request triage operations

- Draft incoming requests (before a spec exists) live under `docs/requests/<request-slug>.md`, with `**Category:** bug | enhancement` and `**Status:** needs-triage | needs-info | ready-for-agent | ready-for-human | wontfix`.
- Requests attached to a spec should be tracked through the existing implementation ticket files, not duplicated as GitHub Issues.
- `ready-for-agent` tickets must contain an `## Agent Brief` or explicit, self-contained, testable acceptance criteria. `claimed` and `resolved` are execution states; triage must preserve them.
- Rejected enhancement decisions may be documented under `.out-of-scope/` and linked from the request file.

## Wayfinding operations (decision tickets, NOT implementation tickets)

- Map: `docs/specs/<feature-slug>/wayfinder/map.md`.
- Decision tickets: `docs/specs/<feature-slug>/wayfinder/decisions/<NN>-<slug>.md`.
- Each decision ticket carries `**Type:** research | prototype | grilling | task`, `**Status:** open | claimed | resolved | out-of-scope`, `**Blocked by:** <filenames or None>`, a `## Question`, and, once settled, a `## Answer`.
- The map contains `## Destination`, `## Notes`, `## Decisions so far`, `## Not yet specified`, and `## Out of scope`.
- Frontier: open, unclaimed decision files for which every blocker is resolved. Claim by committing `claimed` before work; resolve by adding the answer, setting `resolved`, and adding a linked one-line summary to the map.
- These decision files are deliberately **not** in the `tickets/` implementation directory and are not executable `ready-for-agent` tasks. Convert agreed decisions into `spec.md` and new `tickets/` only through `to-spec` and `to-tickets`.

## Compatibility with unmodified upstream skills
This tracker document supplies the exact project-specific issue-tracker rules expected by upstream `implement-spec` and `implement`. Use the Markdown path passed by the user, not an Issue number. The upstream skills remain untouched. The local agent must be working in or against this target repository and able to read these files.
