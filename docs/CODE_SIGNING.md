# Signing the Windows installer

Cove for Windows is an Electron NSIS installer (`Cove-<version>-setup.exe`). It is
currently unsigned, so Windows shows **Unknown publisher** and SmartScreen may
ask for **More info → Run anyway** on the first install.

Signing proves who published the file. It does not remove every SmartScreen
warning at once: Microsoft builds reputation from the signing identity and the
number of clean installs. A new certificate starts with little reputation.
EV certificates no longer bypass SmartScreen immediately; that changed in 2024.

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
An organisation in a supported country can also use Azure, but it needs a
registered organisation with a tax history of three or more years, not a sole
trader account.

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

The Windows workflow signs the installer with Azure Artifact Signing. It uses a
user-assigned managed identity and GitHub OIDC, so there is no client secret.

In Azure:

1. Create an Artifact Signing account and a Public Trust certificate profile,
   and finish the identity validation. Signing fails until it is complete.
2. Create a user-assigned managed identity and add a federated credential for
   GitHub. Use the environment `release`, so the subject is
   `repo:btwfrost@156879311/cove@1491960436:environment:release`.
3. Give the identity the **Artifact Signing Certificate Profile Signer** role on
   the Artifact Signing account.

In GitHub, add these Actions secrets:

| Secret | Value |
| --- | --- |
| `AZURE_CLIENT_ID` | The managed identity's Client ID |
| `AZURE_TENANT_ID` | The Entra tenant ID |
| `AZURE_SUBSCRIPTION_ID` | The Azure subscription ID |

Add these Actions variables, at repository level or on the `release`
environment:

| Variable | Value |
| --- | --- |
| `AZURE_SIGNING_ACCOUNT` | The Artifact Signing account name |
| `AZURE_SIGNING_PROFILE` | The certificate profile name |
| `AZURE_SIGNING_PUBLISHER` | The certificate CN, copied exactly from the profile preview |
| `AZURE_SIGNING_ENDPOINT` | Optional. Default `https://eus.codesigning.azure.net` |

Create the `release` environment under **Settings → Environments** before the
first run. Put the secrets and variables there if you keep them out of the
repository. The workflow fails before the login if a signing variable is empty.

The workflow logs in with `azure/login`, then runs `npm run dist` in `desktop`.
`electron-builder.config.js` adds `win.azureSignOptions` only when the three
signing values are set, so a local build stays unsigned unless you set them.
After the build, the workflow reads the installer with
`Get-AuthenticodeSignature`. It fails unless the status is `Valid` and the
signer's simple name equals `AZURE_SIGNING_PUBLISHER`.

The publisher name must match the certificate CN exactly. `electron-updater`
uses it to check each update. A wrong name breaks automatic updates after the
first signed release.

To sign a local build, set the values in PowerShell and run the build:

```powershell
$env:AZURE_SIGNING_ACCOUNT = "cove-signing"
$env:AZURE_SIGNING_PROFILE = "cove-public"
$env:AZURE_SIGNING_PUBLISHER = "the certificate CN"
$env:AZURE_SIGNING_ENDPOINT = "https://eus.codesigning.azure.net"
npm run desktop:dist
```

Sign in first with `az login`. Do not put the certificate or any secret in the
repository.

## After the first signed release

- The first signed build must use a new version. 1.0.13 is already published,
  so the desktop version is now 1.0.14. Raise it again for every later release.
- Download the `cove-windows` artifact from the workflow run. Copy the signed
  installer, its `.blockmap` and `latest.yml` into `desktop/builds/`, then
  commit and push. The Desktop release workflow publishes them.
- The publisher changes from **Unknown** to the certificate name on the first
  signed installer. That is expected, and it happens only once.
- Use the same publisher identity for every release. Changing certificates
  resets the reputation that SmartScreen has learned.
- Submit the signed installer to Microsoft at
  <https://www.microsoft.com/en-us/wdsi/filesubmission> if it is still flagged.
- Keep the previous installer and `latest.yml` in `desktop/builds/` so the
  updater can verify the new release.
- Check the signature before upload:

```powershell
Get-AuthenticodeSignature .\Cove-1.0.14-setup.exe
```

The status should be `Valid`. The signer should be the expected publisher, not
`Unknown`.
