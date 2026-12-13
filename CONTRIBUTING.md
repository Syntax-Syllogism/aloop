# Contributing to aloop

Thanks for your interest in aloop. This is a hobbyist project, and all kinds of contributions are welcome.

## Ways to help

- **Report a bug.** Open an issue with a clear description and the steps to reproduce it.
- **Suggest a feature.** Open an issue to talk it through first.
- **Send a pull request.**
  1. Fork the repository and create a branch.
  2. Make your change, with clear code and comments where they help.
  3. Run `npm test` and make sure it passes.
  4. Open a pull request that describes what you changed and why.

## Development setup

See the [README](README.md#development) to set up the project locally.

To run a single test file, use `node --import ./test/block-real-engines.mjs --test test/platform.test.mjs`.
The preload blocks Claude, Codex, `gh`, and `glab` when a test has no fixture for them.

`npm test` skips the Node tests listed in `.ss-bot/quarantine.json`, which tracks flaky tests. `npm run test:quarantined` runs only those tests, and CI runs them as a non-blocking step. Edit that file by hand only to release a test you have fixed.

## Code of Conduct

This project follows a [Code of Conduct](CODE_OF_CONDUCT.md). By taking part, you agree to abide by it.
