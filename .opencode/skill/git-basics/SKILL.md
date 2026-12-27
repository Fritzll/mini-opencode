---
name: git-basics
description: Safe git workflow conventions. Use when the user asks to commit, branch, or manage a git repository.
---

# Git basics

Follow these conventions when working with git:

1. Never commit directly to `main`/`master`. Create a branch named
   `type/short-description` (for example `fix/login-crash`).
2. Before committing, run `git status` and `git diff --stat` to review changes.
3. Commit messages use conventional commits: `type(scope): summary`
   (for example `feat(cli): add --print mode`).
4. Never use `git push --force` on shared branches.
5. Never commit secrets, `.env` files, or credentials.
