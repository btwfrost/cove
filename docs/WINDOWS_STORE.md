# Shipping Cove for Windows through the Microsoft Store

The Store is the alternative to code signing the direct download. Microsoft
signs the package with its own certificate, so Windows shows no **Unknown
publisher** warning, and the Store delivers updates. Signing the NSIS installer
is paused; this route needs no certificate purchase.

## What it needs

- A Microsoft Partner Center account. An individual account needs an identity
  check and a one-time fee; a company account needs business verification. The
  account is the slow step, so start there.
- The app packaged as **MSIX** for x64, with the Store identity values from
  Partner Center: package name, publisher display name, publisher id, and the
  application id.
- Store listing assets: name, short and long description, screenshots, a
  1:1 icon, age rating, privacy policy URL, support URL and the price (free).
- Policy review. The app is a chat client; declare that it has user-generated
  content, that people can report messages and block people, and that the
  privacy policy explains what is stored.

## What changes in this repository

- `desktop/package.json` gains the Store identity and a second build command.
  Keep the NSIS build for the direct download: the two packages can ship side
  by side.
- `electron-builder` 26 has no MSIX target. The package is made outside it with
  the Windows SDK `makeappx.exe`, from the same `win-unpacked` output, or with
  the Electron Forge MSIX maker. Pick one and script it; do not hand-build it.
- The updater is disabled in the Store build. The Store owns updates, and
  `electron-updater` would fight it.
- A CI job builds the MSIX unsigned for validation, then uploads the
  `.msixupload` to Partner Center. The Store signs the package on submission.
  The identity check for the Store is separate from Azure Artifact Signing.
- The download page gains one line: "Also on the Microsoft Store", shown only
  when the listing is live.

## Checklist

1. Partner Center account approved.
2. App identity values copied into the desktop build config.
3. `makeappx pack` output installs on a clean Windows 11 machine.
4. Screenshots and descriptions written from the live app.
5. Privacy policy URL and support URL are public.
6. Submission passes the Store's automated checks.
7. The listing is live; the download page links to it.

Until step 7, the direct installer stays unsigned and the SmartScreen note on
the download page stays accurate.
