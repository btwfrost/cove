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
Get-AuthenticodeSignature .\Cove-1.0.13-setup.exe
```

The status should be `Valid`. The signer should be the expected publisher, not
`Unknown`.
