# Contributing

Thanks for contributing to Codex Dock.

1. Fork the repository and create a focused branch.
2. Use Node.js 22, the version used in CI. Run `npm ci` and `npm test`.
3. Use `F5` in VS Code to test in an Extension Development Host with the
   official OpenAI Codex extension installed.
4. Keep new UI strings localized in both `l10n/bundle.l10n.json` and
   `l10n/bundle.l10n.zh-cn.json`. Command titles and setting descriptions
   belong in `package.nls.json` and `package.nls.zh-cn.json`.
5. Submit a pull request to `develop` describing the user-visible behavior and validation.

Please do not add analytics, advertising, paid features, or dependencies on
unofficial remote Codex services.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/). The release
workflow copies both the subject and the body of each commit into the public
changelog, so describe user-visible changes and leave out private details.

- Use `feat`, `fix`, `perf`, `revert`, `docs`, `refactor`, `test`, `ci`,
  `chore`, `build` or `style`. Other types appear under a general heading.
- Mark an incompatible change with `!` after the type or a `BREAKING CHANGE:`
  line.

Do not edit `CHANGELOG.md` or the version in `package.json` and
`package-lock.json`. The workflow overwrites manual changelog entries and stops
if the version on `develop` differs from `main`.

## Releases

Push changes to `develop`. The workflow maintains one pull request from
`release/next` to `main`. Only the workflow should write to `release/next`.
Each new push refreshes the same request, including documentation-only changes.
Without a single version label, the branch points to the development commit.
The workflow replaces its one generated version commit using a lease when
the selection or development commit changes.

Choose exactly one label on the release pull request:

- `release:patch` increments the patch version.
- `release:minor` increments the minor version and resets the patch version.
- `release:major` increments the major version and resets both lower components.

Each release increments the version in `package.json` on `main` according to the selected label.
Commit types only organize the changelog. Changing labels recalculates the
version from the same base. Missing or conflicting labels block publication.

Wait for `release/version` to pass and check the updated version before using
**Create a merge commit**. Keep the label through publication. The workflow
checks the version again before tagging, publishes the same VSIX to GitHub
Releases and the Visual Studio Marketplace, then merges the release into
`develop`. After a successful sync, it deletes the merged `release/next`
branch. Resolve any sync conflict before the next release.

### Repository setup

Maintainers complete these steps once for each repository, including after a
move or rename:

1. Create the `develop` branch from `main`.
2. Create the `release:patch`, `release:minor` and `release:major` labels.
3. In the Actions settings, allow GitHub Actions to create pull requests.
4. Allow merge commits, and require the `release/version` status on `main`.
   Without this rule, a failed check does not prevent a merge.
5. In the Visual Studio Marketplace, add this repository and `publish.yml` as a
   trusted publisher for the extension. The workflow stores no access token.
