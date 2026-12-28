# Signing the Windows installer

Cove for Windows is an Electron NSIS installer (`Cove-<version>-setup.exe`). It is
currently unsigned, so Windows shows **Unknown publisher** and SmartScreen may
ask for **More info → Run anyway** on the first install.

Signing proves who published the file. It does not remove every SmartScreen
warning at once: Microsoft builds reputation from the signing identity and the
number of clean installs. A new certificate starts with little reputation.
EV certificates no longer bypass SmartScreen immediately; that changed in 2024.

## Rust desktop (Tauri) signing and release

The Rust desktop installer uses `.github/workflows/rust-desktop-release.yml`.
It is a manual workflow that signs, checks and optionally publishes
`Cove-Rust-Preview-<version>-setup.exe`, its `.sig` file and `latest.yml`.
It does not replace the Electron release jobs.

Required GitHub Actions repository secrets for the Tauri updater signature:

| Secret | Value |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | Full content of the Tauri updater `.key` file as a literal key string (not a path; the workflow uses `signer sign`). Generate a pair with `npx --yes @tauri-apps/cli@2 signer generate -w ~/.tauri/cove.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password for the Tauri key, if it has one |
| `TAURI_SIGNING_PUBLIC_KEY` | Tauri updater public key: the content of the `.key.pub` file that `signer generate` writes next to `cove.key`. Used to verify `.sig` in the workflow |

Optional Windows Authenticode signing secrets:

| Secret | Value |
| --- | --- |
| `WINDOWS_CERTIFICATE` | Base64 of the code-signing PFX. In PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\keys\cove.pfx"))` |
| `WINDOWS_CERTIFICATE_PASSWORD` | Password for the PFX |

The workflow has four safeguards:

- Set the Tauri private key and public key together. The Tauri key password
  is optional. The Windows Authenticode pair is optional, but the two Windows
  values must be set together. With no Tauri secrets it prints a skip notice
  and does not build, sign or publish. A partial set fails before the build.
- The tag input must already exist. When signing is configured, the tag must
  contain the Rust desktop crate and equal `v<version>` or `rust-v<version>`
  from `rust/crates/cove-desktop/tauri.conf.json` (use `rust-v<version>` when
  `v<version>` already belongs to an Electron release), and must match
  `rust/crates/cove-desktop/tauri.pub.key` (the base64-encoded public key).
  Set the new version in root `version.json` and run `npm run version:sync`
  before a new release; the tag must match `version.json` and
  `tauri.conf.json`.
- With `publish=false` (the default), it runs format, clippy and GUI tests,
  builds the NSIS installer (with the imported PFX when the Windows pair is
  set, otherwise without Authenticode signing), runs the seven desktop smoke
  checks, renames the installer, writes `latest.yml`, signs the installer with
  the Tauri key, checks `Get-AuthenticodeSignature` only when Windows signing is
  configured, requires a non-empty `.sig`, verifies the `.sig` against
  `TAURI_SIGNING_PUBLIC_KEY` and the signed file name and app version, checks
  the `latest.yml` SHA-512 against the installer, and uploads the files as a
  14-day workflow artifact only.
- With `publish=true`, it also uploads the three files to the existing release.
  It refuses to overwrite matching assets that are already on the release.

The app updater requires the base64 SHA-512 in `latest.yml` and always checks
it before staging an update. The workflow verifies the `.sig` file with
`rust/crates/cove-desktop/examples/verify-tauri-signature.rs`
(`minisign-verify`): it checks the installer bytes, the public key, the signed
file name and `version:<version>` in the trusted comment. The verifier requires
`--version`; the workflow passes the release version. The app updater also
reads the sibling `.sig` at runtime and verifies it with the production public
key embedded from `tauri.pub.key` (plus feed SHA-512, size, file name and
version) before staging. `COVE_UPDATE_PUBLIC_KEY` can override that key only for
smoke or rehearsal tests. When no Windows PFX is configured, the installer is
not Authenticode-signed and Windows may show **Unknown publisher**. The Tauri
updater `.sig` and `latest.yml` SHA-512 are still required and verified.

`scripts/checks/rust-desktop-signing-dry-run.mjs` dry-runs the Tauri signing
path without repository secrets. It generates two temporary Tauri key pairs
outside the repository, signs a temporary copy of the prepared installer with
`tauri signer sign --app-version`, runs the verifier, rejects a wrong version,
wrong key, tampered installer and renamed installer, checks `latest.yml`
SHA-512 and removes the temporary folder. It runs in `rust-desktop-windows.yml`
without repository secrets and never publishes.

Run the signing workflow from **Actions → Release Rust desktop installer → Run
workflow**. With no signing secrets configured it exits successfully after the
guard notice.

Current releases (28 December 2026): the rolling `rust-latest` pre-release
holds **Cove Rust Preview `1.0.43`** (`Cove-Rust-Preview-setup.exe`, 3,912,408
bytes, SHA-256
`a5d5b0f1aae53bbfad1b7b850036454630b438049ef200eb3da18b7d5ea81067`,
`Cove-Rust-Preview-setup.exe.sig` and `latest.yml`). The versioned release is
`rust-v1.0.43` at
<https://github.com/btwfrost/cove/releases/tag/rust-v1.0.43>, with
`Cove-Rust-Preview-1.0.43-setup.exe`, its `.sig` and `latest.yml`. Electron
`v1.0.44` is a separate, non-prerelease release at
<https://github.com/btwfrost/cove/releases/tag/v1.0.44> with
`Cove-1.0.44-setup.exe` (121,896,532 bytes, SHA-256
`16cfbc71ef354fb2eedecbd492e4202937b2c05300299fabf1841e75d456e941`), its
`.blockmap` and `latest.yml`. Publish run 52238259320 uploaded the Electron
assets; the downloaded release copy matches the local installer, blockmap and
latest.yml, and the feed SHA-512
`ooiMv2dyffq2f4w2vFAWewFNclb031LH7ih/lqMLflVhBZ1tqyEuIA6mr7J3TBoA8IlWhTQ0ol8qBktB2Wc6Ig==`.
Guarded Rust release run 52238259133 passed format, clippy, tests, the desktop
smoke checks, signing and signature verification, then published `rust-v1.0.43`
and updated the rolling feed. The versioned and rolling Rust installers are
identical (3,912,408 bytes, SHA-512
`WqdeOcLBb36Shl9ua+LYy7vmk2i3ziA52Dj3H0GsQfvbF4qJtJuCnLkABwLcAp+uF1UPsfQ4IOJbzeHJ+bwxcg==`);
both `latest.yml` files match the downloaded installer size and SHA-512, and
both `.sig` files were verified against the repository public key with the
signed file name and version 1.0.43. `releases/latest` is Electron `v1.0.44`.
Since the default download switch on 27 December 2026, `/download/windows` and
`/download/rust` serve the rolling Rust Preview installer; the standard app is
at `/download/standard` and `/download/electron`. `/api/config` reports
`desktopVersion: "1.0.44"` and `rustDesktopVersion: "1.0.43"`. Checks run
52238203421 passed after a rerun of the Rust web browser job; Self-host check
run 52238203369 passed on the tagged code commit. Windows Authenticode is not
configured (`NotSigned`) for either installer.

Installed Cove `1.0.44` and Cove Rust Preview `1.0.43` were tested on 28
December 2026. Window-visible launch time was measured on warm copied profiles:
Cove for Windows showed its main window in 495–777 ms (was 1,076–1,147 ms for
`1.0.43`), and Cove Rust Preview showed its main window in 1,720–1,888 ms (was
1,860–1,984 ms for `1.0.42`). Both installed apps opened signed in, showed the
sign-in window with a fresh profile, started hidden with a live session, and
Cove for Windows closed to the tray without exiting and came back on a second
launch.

On 26 December 2026, installed published `1.0.33` used `--smoke-update-apply`
with the default production feed to download and verify the signed `1.0.34`
update, install it in place, and reopen once as `1.0.34`; the restarted app then
logged the production feed as current. The updater starts installers with
`/S /UPDATE /R`, and the NSIS hook restarts the app after silent updates from
`1.0.33` and older. A fresh silent install stays closed. On 26 December 2026,
installed published Cove 1.0.37 found and downloaded 1.0.38 from the production
feed, installed it in place after **Restart now**, and reopened as 1.0.38.
Installed published Cove Rust Preview 1.0.35 found and downloaded 1.0.36,
verified its signature, installed it in place after **Restart now**, and
reopened as 1.0.36; the restarted app logged the production feed as current.
Installed Cove 1.0.38 and Cove Rust Preview 1.0.36 then signed in as two
temporary production accounts and made two direct production calls. The Rust
call popup rang (`ringing=on`) and closed on Accept in both calls, both apps
reached the connected call bar, RTP flowed in both directions, and Leave from
Cove 1.0.38 and Leave from Rust 1.0.36 each cleared both call bars. The first
call used the default Turtle Beach headset devices. The physical microphone
returned zero samples even though Windows showed its endpoints unmuted, so
real microphone audio could not be confirmed. Test tones supplied as the
capture input in both apps reached both remote streams (mean RMS 0.26, peak
0.38 on each side; 368 RTP packets each way), confirming decoded audio in both
directions. The temporary accounts were deleted. A clean Windows VM test was
not run because no VM software or usable Windows image is available on the
host.

Earlier Rust release: `v1.0.21` is a separate pre-release at
<https://github.com/btwfrost/cove/releases/tag/v1.0.21> with
`Cove-1.0.21-setup.exe` (4,021,244 bytes).

### Rust release checklist

1. Add `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PUBLIC_KEY` (the `.key.pub`
   content, matching `rust/crates/cove-desktop/tauri.pub.key`) and the key
   password if it has one as repository secrets. The
   Windows certificate pair is optional. Do not add fake or placeholder keys.
   Run `node scripts/checks/rust-desktop-signing-dry-run.mjs` after a local
   build and `node scripts/prepare-rust-desktop-release.mjs` to test the Tauri
   signing path with temporary keys.
2. Set the new Rust Preview version in root `version.json` under `rustDesktop`,
   run `npm run version:sync` to update the manifests and `Cargo.lock`, run
   `npm run version:check`, commit and push, then push tag `v<version>`. If
   `v<version>` already belongs to an Electron release (for example `v1.0.34`),
   push `rust-v<version>` instead and use that tag for the Rust release. Never
   reuse or move an Electron tag for a Rust release.
3. Create a GitHub release for that tag (`v<version>` or `rust-v<version>`). Do
   not add Rust assets to the existing Electron releases. A Rust-only release
   can be a pre-release or not marked latest until the production download
   switch is approved.
4. Run the workflow with that tag and `publish=false`. Download the
   `cove-desktop-rust-windows-signed` artifact and check the `.sig`, `latest.yml`
   and, when Windows signing is configured, the Authenticode signature. The
   workflow verifies the Tauri signature with the repository public key before
   upload.
5. Run the workflow again with `publish=true` to upload the three assets to the
   release. Check the release and run the clean Windows install, update and
   uninstall test.
6. Update the site download and production release only after that test passes
   and the change is approved. The production Windows download stays on
   Electron until then.

## The cheap options

Prices checked 12 December 2026. Check the provider's page before paying.

| Option | Cost | Who can use it | Notes |
| --- | --- | --- | --- |
| **SignPath Foundation** | Free for accepted open-source projects | Open-source projects that pass review | SignPath's name is the publisher. Built for GitHub Actions. The project must have a public repository, an OSI licence and a code-signing policy. |
| **Certum Open Source Code Signing (cloud)** | €49/year | Individual open-source developers | Your name appears after the fixed words "Open Source Developer". Only for non-commercial open-source releases. Signing uses the SimplySign desktop app and phone approval, not a plain CI key. |
| **Azure Artifact Signing** (formerly Trusted Signing) | $9.99/month (5,000 signatures) | Organisations in the US, Canada, EU, UK, Australia, New Zealand, Japan, South Korea, Singapore, Switzerland, Norway and Israel; **individuals only in the US and Canada** | No USB token. Needs an Azure account and identity check. Reputation still builds over time. |
| **Certum Standard OV** | from about €139/year | Anyone | General commercial certificate, not limited to open source. USB card or cloud signing. |
| **Microsoft Store (MSIX)** | Free account, Microsoft re-signs | Anyone accepted into the Store | No SmartScreen warning for a Store install, but this is a different package and distribution path, not a signature for the current NSIS `.exe`. |

## Recommendation for Cove

1. **Apply to SignPath Foundation first.** Cove is MIT-licensed, public at
   <https://github.com/btwfrost/cove>, and releases through GitHub. It fits the
   programme. This is the only free route that gives a trusted publisher name.
2. **If SignPath does not accept the project, buy Certum Open Source at €49/year.**
   It is the cheapest paid option for an individual outside the US and Canada.
   The certificate must only sign the open-source Cove builds.
3. **Do not buy an EV certificate just for SmartScreen.** It costs more and no
   longer gives an instant bypass. Use an OV certificate and build reputation.

If the operator is an individual in the US or Canada and wants CI signing
without a USB token, Azure Artifact Signing at $9.99/month is the next option.
An organisation in any of those countries can also use Azure, but it needs a
registered organisation, not a sole trader account.

`CODE_SIGNING_POLICY.md` in the repository root is the policy SignPath asks for.
Submit it with the application.

## Signing the build

### A PFX file (local OV certificate)

Keep the PFX and its password out of git. On Windows PowerShell:

```powershell
$env:CSC_LINK = "C:\keys\cove.pfx"
$env:CSC_KEY_PASSWORD = "the-pfx-password"
npm run desktop:dist
```

`electron-builder` reads `CSC_LINK` and `CSC_KEY_PASSWORD`, signs the installer
and writes the signature into the release. Never commit the PFX, the password,
or a signed installer that embeds a private key.

### Certum cloud certificate

Certum's cloud certificate lives in the SimplySign virtual card. Install
SimplySign Desktop, sign in with the phone approval, then let `signtool` use the
certificate in the Windows certificate store. For an automated build, use a
Windows runner with SimplySign available and a custom `electron-builder` sign
hook. Do not try to export the key: the cloud service is designed to prevent
that.

### Azure Artifact Signing

Create an Artifact Signing account and certificate profile in Azure, grant the
build identity the **Artifact Signing Certificate Profile Signer** role, and
call the signing service from the release job (Microsoft publishes a GitHub
Action for the service and a `signtool` integration). `electron-builder`
can call a custom sign hook if its built-in provider does not cover the account
setup. Keep the Azure credentials in GitHub Actions secrets, never in the repo.

## After the first signed release

- Use the same publisher identity for every release. Changing certificates
  resets the reputation that SmartScreen has learned.
- Submit the signed installer to Microsoft at
  <https://www.microsoft.com/en-us/wdsi/filesubmission> if it is still flagged.
- Keep the previous installer and `latest.yml` in `desktop/builds/` so the
  updater can verify the new release.
- Check the signature before upload. Change the version to the build you are
  checking:

```powershell
Get-AuthenticodeSignature .\Cove-1.0.18-setup.exe
```

The status should be `Valid`. The signer should be the expected publisher, not
`Unknown`.

## Sign a build today

Cove ships **unsigned** today. Until a certificate exists, Windows shows
**Unknown publisher** and SmartScreen may ask for **More info → Run anyway** on
the first install. This section is ready for a certificate; it does not contain
one, and nothing here makes the current installer signed.

### 1. Set two environment variables

Use PowerShell on the build machine. Keep both values out of git, out of chat and
out of CI logs.

```powershell
$env:CSC_LINK = "C:\keys\cove.pfx"        # a file path, or the base64 of the .pfx
$env:CSC_KEY_PASSWORD = "the-pfx-password"
```

`electron-builder` reads these two names. `CSC_LINK` accepts a path or a base64
string. Do not put a certificate path or a password in `package.json`.

### 2. Build

```powershell
npm --prefix desktop run dist
```

The installer lands in `desktop/release/`. The `win.signingHashAlgorithms`
setting uses SHA-256. When the two variables are missing, the same command still
builds an unsigned installer; it does not fail.

### 3. Check the signature

```powershell
signtool verify /pa .\desktop\release\Cove-1.0.18-setup.exe
```

Or:

```powershell
Get-AuthenticodeSignature .\desktop\release\Cove-1.0.18-setup.exe
```

The status must be `Valid`, and the signer must be the expected publisher. A
`NotSigned` status means the two variables were missing or wrong.

### 4. The two routes

1. **SignPath Foundation** — free for accepted open-source projects. Apply here
   first.
2. **Certum Open Source** — about €49/year for an individual open-source
   developer. Use it if SignPath does not accept the project.

The SignPath application asks for:

- a public repository with an OSI licence (Cove is MIT at
  <https://github.com/btwfrost/cove>);
- the code-signing policy at the repository root (`CODE_SIGNING_POLICY.md`);
- a reproducible build in CI;
- a release workflow that signs only the built installer, never pull-request
  output or a developer machine.

SignPath signs with its own publisher name. Certum signs with the developer's
name after the words "Open Source Developer". Either way, use the same identity
for every release, because a new identity resets the SmartScreen reputation.
The comparison table and the cloud-certificate steps are above.
