# Contributing to Gaplist

Thanks for helping with Gaplist.

## Issues

Check the [issues](https://github.com/gaplist/gaplist/issues) before opening a new one.

For a bug, include:

- The Gaplist version, from the [releases](https://github.com/gaplist/gaplist/releases)
- How you run it, and your operating system
- The music tracker involved, if there is one
- Steps to reproduce it
- What happened, and what you expected

Leave API keys, tokens, cookies, and passwords out of issues and logs.

For a feature, describe the problem and the change you'd like.

## Pull requests

Open pull requests against `master`.

1. Fork the repository and create a branch from `master`.
2. Keep the change focused.
3. Run the tests:

   ```bash
   docker compose run --rm --entrypoint node gaplist --test "tests/*.test.js"
   ```

4. Open the pull request and describe what changed.

The `stable` branch follows released versions. Releases move it forward, so changes go to `master`.
