# Try in TryMyDev: the GitHub Action

Let reviewers and testers start your pull requests in one click.

## Add it

Create `.github/workflows/trymydev.yml` in your repository:

```yaml
name: Try in TryMyDev
on:
  pull_request:
    types: [opened, reopened]
permissions:
  pull-requests: write
jobs:
  comment:
    runs-on: ubuntu-latest
    steps:
      - uses: Lorchie/TryMyDev@main
```

Optional inputs:

- `message`: extra text added under the link, for example what to test.
- `github-token`: the token that writes the comment. The default is the workflow's own token.

## What it does

On each new pull request, the action writes one comment with a "Try in TryMyDev" badge and a link to
`https://lorchie.github.io/TryMyDev/try/#<pull request address>`. Run again on the same pull request, it
updates that comment instead of adding another.

The link opens a small page. Its "Open in TryMyDev" button fills in TryMyDev's address box. Nothing starts
by itself: TryMyDev shows every command first, and the tester approves them.

The page is hosted by TryMyDev: you have nothing to publish. Someone without TryMyDev finds the installer for
their system there, with the steps to follow.

The action checks out nothing and runs nothing from the pull request. It only reads the event and writes a
comment.

## Pull requests from forks

GitHub gives a workflow started by a fork's pull request a read-only token. The action cannot comment then.
It does not fail: it logs a notice with the link instead.

The action does not use `pull_request_target` to get around this. A tester can still paste the pull request's
address into TryMyDev.

## A badge in your README

To let anyone start your default branch, add this to your README. Replace `owner/repo` with your repository:

```markdown
[![Try in TryMyDev](https://img.shields.io/badge/Try%20in-TryMyDev-6C8CFF)](https://lorchie.github.io/TryMyDev/try/#https://github.com/owner/repo)
```

For another branch, point at `https://github.com/owner/repo/tree/<branch>`.

To make your project start every time, commit a `trymydev.json`. See the README: "For developers: make it start every time".
