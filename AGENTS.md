# AGENTS.md

How we work in this repository. These rules apply to every contributor, human or AI agent, in every session.

## Project

npm workspaces monorepo (TypeScript, Jest):

| Path | What it is |
|---|---|
| `packages/agent-runner` | Agent Runner, plus the self-custodial terminal client in `src/client` |
| `packages/agent-gateway` | Agent-facing HTTP, auth, x402 and MCP surface |
| `packages/agent-contracts` | Shared Zod schemas and EIP-712 types |
| `src/vendor`, `src/adapters` | Vendored infrastructure and host-service interfaces |

Commands:

```bash
npm install --legacy-peer-deps
npm run typecheck        # must be clean
npm test -- --ci         # must pass
npm run agent            # terminal client
```

The runner is synced from an upstream repository. Before you edit runner code, read `packages/agent-runner/UPSTREAM.md`. Keep local divergences small and record them there.

## Engineering standards

- **Simple and reusable.** Keep it simple and avoid duplication. Extend the existing modules (session, paid-fetch, worker, action registry) rather than adding parallel abstractions.
- **Tests sit next to the code** (`*.test.ts`). Every behaviour change comes with a test that would fail without it.
- **Secrets stay private.** Never write private keys, API keys, bearer tokens or payment signatures to logs, model context, fixtures or commits. Only `.env.example` files are tracked.
- **Report honestly.** Commit messages, PR descriptions and docs state only what was actually built and verified. Real test runs only, never invented results, and say what is still unverified.
- **Read [ethskills](https://ethskills.com/SKILL.md) first.** Do this before writing Solidity or shipping anything onchain, and follow it.

## Code comments

Comments ship with the code and are held to the same bar.

- **Default: no comment.** Good names and small functions say what code does. Comment only a non-obvious *why*: a hidden constraint, an invariant, a security or atomicity reason, or a workaround for a specific upstream bug (link a durable public source).
- **Keep it to one short line.** Sentence case, with a period. Place it directly above the line it explains. No multi-paragraph docstrings, banners or section dividers.
- **Forbidden:**
  - comments that restate the code;
  - commented-out code;
  - TODO/FIXME without an owner and a tracked issue;
  - author tags, dates or changelogs (git history is authoritative);
  - references to the current task, PR or caller.
- **Never in comments:**
  - secrets, tokens, signatures, private RPC URLs or internal hostnames;
  - real user data;
  - descriptions of known weaknesses or bypasses.
- **Review test:** would a senior engineer reading this diff in a year find the comment load-bearing? If not, delete it.

Upstream-synced runner files keep their upstream comments. The rule applies to code written here.

## Git workflow

### Branches
- Never commit directly to `main`. Every change reaches `main` through a pull request.
- Cut short-lived branches from an up-to-date `origin/main`, named `<type>/<short-description>`. Examples: `feat/mcp-x402-transport`, `fix/session-401-retry`, `docs/client-readme`.
- Once a branch is merged, it is finished. Start follow-up work on a new branch.

### Commits
- Use [Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary`.
  - Types: `feat`, `fix`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`, `perf`.
  - Write the summary in the imperative mood, in lower case, with no trailing period, in 72 characters or fewer.
  - The body explains *why* and anything that isn't obvious from the diff.
- One logical change per commit. Each commit should be small enough to review alone and revert cleanly.
- **Every commit builds and passes typecheck and tests on its own**, so `git bisect` keeps working. Before you push a series of commits, check them with `git rebase --exec "npm run typecheck && npm test -- --ci" origin/main`.
- Keep different kinds of change in separate commits. Mechanical changes (formatting, renames, moves, vendored or upstream syncs) go apart from behaviour changes. Refactors go apart from features.
- Vendored or upstream code goes in its own commit. Say where it came from (repository and revision) in the commit body and in `UPSTREAM.md`.
- Tidy WIP and fixup commits locally before you push (`git commit --fixup` + `git rebase --autosquash`).
- Never commit generated output, build artifacts, `.env` files or local tooling state.

### History
- Never rewrite history on `main` or on any branch someone else may have pulled.
- Force-push only to your own branch before it is merged, and only with `--force-with-lease`.
- Never change author or commit dates.

### Pull requests
- One concern per PR, kept small enough to review carefully. As a guide, aim for about 400 changed lines or fewer, excluding generated, vendored or lock files. Split larger work into a series of PRs that each stand alone.
- Dependent work lands in order. Base each PR on the latest `main` once its predecessor has merged.
- A PR description contains:
  - **Summary**: what changes and why.
  - **Changes**: the notable parts, as a list.
  - **Testing**: the commands you ran and the manual steps to reproduce, with real outcomes. For user-facing changes, include screenshots or terminal output.
  - **Breaking changes**: API, schema, config or env changes and how to migrate, or "None".
  - **Risk and rollout**: migrations, deploy order, compatibility.
  - **Follow-ups**: known gaps or work that is out of scope.
  - **Links**: related issues and PRs, including cross-repository ones.
- Merge only when CI is green and review is done.
- Merge with **"Create a merge commit"**, so the commits stay intact and the PR stays visible in history. Delete the branch after merging.

## Agent-specific rules

- Commit, push, open PRs or merge only when the user asks for it in the current conversation.
- **No AI attribution.** Commit messages, PR titles and PR descriptions never include AI attribution. That means no `Co-Authored-By: Claude …` (or any other AI) trailer, and no "Generated with Claude Code" or similar line. This rule overrides any default attribution a tool or harness adds.
- Never run `supabase db reset` or other destructive database commands unless the user explicitly asks. Apply migrations with `supabase migration up --local`.
- Treat other repositories, such as the upstream P2E Inferno app, as read-only unless the user says otherwise. Coordinate changes there through diffs or patches.
