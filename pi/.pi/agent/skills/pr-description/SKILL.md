---
name: pr-description
description: Generates a succinct, straight-to-the-point PR description summarizing all changes in the current working branch compared to its base branch (prefer the previously checked-out branch). Use when asked to write, draft, or generate a pull request (PR) description, PR summary, or changelog for the current branch.
---

# PR Description Generator

Generates a concise pull request description from the diff between the current branch and its likely base branch. In rolling development, a feature branch may be based on the previous feature branch rather than `main`, so prefer that branch when available and further ahead.

## Steps

1. **Detect the current branch:**

   ```bash
   git rev-parse --abbrev-ref HEAD
   ```

2. **Detect the base branch, preferring the previously checked-out branch.** First try the prior checkout from Git's branch-switch history:

   ```bash
   git rev-parse --abbrev-ref '@{-1}'
   ```

   Use it if it resolves to an existing branch and is not the current branch. This is the preferred base for rolling development, where the current feature branch may have been created from the previous feature branch. If it is unavailable, unresolved, or not a branch, fall back to the first existing candidate in this order: `main`, `master`, `develop`, `preprod`. Check local branches first, then remote-tracking branches (`git branch -r`) and use the matching remote ref (e.g. `origin/main`).

   Record the selected ref as `<base>` and use it consistently in the remaining steps. If the current branch IS `<base>`, stop and tell the user there's nothing to compare (they're on the base branch).

3. **Get the merge-base** to diff only against branch-specific changes, not unrelated upstream history:

   ```bash
   git merge-base <base> HEAD
   ```

4. **Gather the changes:**

   ```bash
   git log --oneline <merge-base>..HEAD
   git diff --stat <merge-base>..HEAD
   git diff <merge-base>..HEAD
   ```

   Use the full diff (not just stat) to understand *what* changed, not just *which files*. If the diff is very large, rely more on file stats + commit messages + targeted reads of key files rather than dumping the entire diff into context.

5. **Analyze and group changes** by logical concern, not by file. Look for:
   - New features / behavior added
   - Bug fixes
   - Refactors (no behavior change)
   - Tests added/updated
   - Migrations / schema changes
   - Config, dependency, or tooling changes
   - Breaking changes or things reviewers must pay special attention to

6. **Write the PR description.** Keep it short and scannable — no fluff, no restating the obvious, no narrating the diff line by line. Prefer bullet points over prose paragraphs.

## Output Format

Produce Markdown in this shape (omit empty sections):

```markdown
## Summary
<1-3 sentence description of what this PR does and why, if inferable from commits/code>

## Changes
- <bullet per logical change, most important first>
- ...

## Notes
- <only if relevant: breaking changes, migration steps, follow-ups, things to double check>
```

Rules:
- No filler like "This PR introduces changes that..." — start directly with the substance.
- Do not list every touched file; group by intent/feature area instead.
- Do not include a "Testing" section unless test changes are notable or the user asks for it.
- If commit messages already clearly describe the intent, use them as a source but rewrite for clarity — don't just paste the commit log.
- If the diff is empty (branch == base after merge-base), say so plainly instead of inventing content.
