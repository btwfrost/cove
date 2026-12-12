# Code signing policy

Cove is an open-source chat and voice application. The source is public at
<https://github.com/btwfrost/cove> under the MIT licence. The Windows installer
is built from that source with `electron-builder` and GitHub Actions.

## Signing approach

Cove applies to the **SignPath Foundation** programme for free code signing of
open-source projects. If the application is accepted, the release workflow sends
the installer to SignPath, and SignPath signs the exact artifact that the public
build produced. The certificate and private key stay in SignPath's hardware
security module. The project never receives or stores a private key.

The public Windows build workflow is
[`.github/workflows/desktop-windows.yml`](.github/workflows/desktop-windows.yml).
It builds the NSIS installer from a tag or by hand and uploads the unsigned
artifact. A signing request uses that artifact.

Until the application is accepted, releases are unsigned. A release is not
presented as signed when it is not. The installer already in `desktop/builds/`
was built before this workflow existed and is unsigned; it is not submitted as
a signed artifact. The current status is stated in
[`docs/CODE_SIGNING.md`](docs/CODE_SIGNING.md).

If the SignPath application is declined, the maintainer may use a Certum Open
Source Code Signing certificate for the same non-commercial open-source builds.
The same rules in this policy apply to that certificate.

## What is signed

- Only release installers built by the public GitHub Actions Windows workflow
  from a commit in <https://github.com/btwfrost/cove>.
- Only artifacts attached to a tagged GitHub release by a maintainer, after the
  signature and SHA-256 hash are checked.
- No locally built, modified, repacked, bundled or third-party binary is signed.
- The signed artifact is the NSIS `.exe` installer for x64 Windows. The
  `.blockmap` and `latest.yml` are release metadata, not signed binaries.

## Roles

| Role | Person or team | Duty |
| --- | --- | --- |
| Maintainer / committer | `btwfrost` | Merges changes, starts a release, approves a signing request |
| Reviewer | A second collaborator, when one is available | Reviews changes to the build and release workflow |
| Signing approver | `btwfrost` | Checks that the artifact came from the expected public workflow and approves it in SignPath |

One person may hold more than one role while the project has a single
maintainer. A signing request is never approved automatically. The approver
checks the repository, commit, workflow run and artifact hash before approval.

## Build and release rules

1. The release is built on a clean GitHub-hosted runner from a commit on the
   `main` branch.
2. Dependencies are installed from the committed lockfile. The build does not
   download an executable or installer from an unofficial source.
3. The workflow uploads the installer as a build artifact. SignPath receives
   that artifact, not a file from a maintainer's computer.
4. After signing, the installer is downloaded and its signature is checked with
   `Get-AuthenticodeSignature` before it is attached to the release.
5. The SHA-256 hash and the signing result are recorded with the release.
6. A signing request that does not match the public workflow is rejected.

## Security and privacy

- The application does not contain malware, adware, bundleware, or a hidden
  installer. It is a chat client and an Electron shell for
  <https://covevoice.com>.
- No private user data, tokens or signing keys are part of the build.
- A report about a bad release can go to <support@covevoice.com> or through the
  contact page. Security reports follow [`SECURITY.md`](SECURITY.md).

## Changes

This policy may change when the release process changes. The current version is
kept in the public repository so that users and signing services can review it.
