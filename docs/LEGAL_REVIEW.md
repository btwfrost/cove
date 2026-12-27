# Legal review notes

This file is a practical checklist for the operator of the hosted Cove service.
It is not legal advice. Laws differ by country, and a lawyer should review the
public pages before the operator relies on them.

The public text lives in `shared/legal.js` and is served at `/terms`,
`/privacy` and `/rules` by the server-rendered pages. The React fallback
(`src/components/legal.tsx`) and the Rust server's copy
(`rust/crates/cove-server/src/public_legal.json`) read the same text. `npm run
check:regressions` checks that the Rust copy matches `shared/legal.js`.

## Identity and contact

- [ ] Put the legal name and a postal address of the controller in the privacy
      notice. An email address alone is often not enough for a UK/EU access
      request or a regulator.
- [ ] Decide whether the operator is a sole trader or a company, and use the
      same identity in the terms, privacy notice, invoices and domain records.
- [ ] Keep the support mailbox monitored. The privacy notice promises an answer
      within 30 days.
- [ ] If the service is offered in the UK, check whether the ICO data protection
      fee applies.
- [ ] If the service is offered in the EU, name the EU representative when
      Article 27 applies.

## Contracts and consumer rights

- [ ] State the governing law and the courts that hear disputes. The current
      wording points at the operator's law but does not name a country.
- [ ] Keep the mandatory consumer rights of the user's country. Do not use a
      clause that tries to remove them.
- [ ] Record acceptance of the terms at sign-up (time, version, account) if the
      operator needs to prove agreement later.
- [ ] Set a notice period for material changes. The current text says continued
      use accepts a change; some countries require more.
- [ ] Check the liability cap and the "as is" wording with a lawyer. A total
      exclusion is not valid everywhere.

## Privacy and data protection

- [ ] Sign or accept the data processing terms for Cloudflare (including R2
      object storage and TURN), Fly.io, Neon Postgres, Brevo, Stripe and any SFU
      voice provider.
- [ ] Confirm the international transfer mechanism for each provider (for
      example the UK Addendum or the EU Standard Contractual Clauses).
- [ ] Keep a record of processing, a retention schedule and a breach procedure.
      The public notice describes the main retention rules; the internal record
      must match them.
- [ ] Check that the database region and the provider list in the privacy notice
      are still true after a migration.
- [ ] Delete or anonymise data when the retention period ends. A promise in the
      notice is not a retention policy by itself.
- [x] Provide a data export in a common format, not only a manual reply. The
      app offers a JSON export in Account settings for the profile, servers and
      messages; keep it aligned with this notice.
- [ ] Review whether voice metadata, IP addresses and server logs are personal
      data under the operator's law. The notice says voice audio is not stored;
      make sure relay and access logs match that statement.
- [ ] Keep the Umami analytics disclosure true: the script host
      (`stats.pastesite.com`), website id, what it records, the cookie-free
      claim and the block instruction. Accept the analytics provider's data
      processing terms if the operator needs them.

## Content, copyright and moderation

- [ ] Use a DMCA designated agent if the operator wants the US safe-harbour
      process. The current text gives a report route but does not claim DMCA
      agent status.
- [ ] Keep a repeat-infringer rule and a record of removals.
- [ ] Check the rules against the Digital Services Act if the service has EU
      users and meets the size thresholds. A small service still needs a way to
      report illegal content.
- [ ] Do not promise a specific moderation time unless the operator can meet it.
- [ ] Keep the age limit at 13 or higher. If the operator targets the UK, check
      the age-appropriate design code and the Online Safety Act duties.

## Bots and the API

- [ ] The bot owner is responsible for the bot. Keep the token hashed, allow
      rotation, and delete the token with the bot. The code already does this.
- [ ] Do not let a bot use a human's profile or a staff label. The code blocks
      reserved names and marks bot accounts.
- [ ] Publish API limits and keep them enforceable. A limit that is not enforced
      is not a real limit.
- [ ] Check that bot profile pictures and banners follow the same copyright and
      moderation rules as user pictures.

## Brand and code licence

- [ ] "Cove" is used by other products. Check the trademark position in the
      operator's market before spending on branding.
- [ ] The MIT licence covers the code. It does not grant a right to use the Cove
      name, logo or hosted service. The terms say this; keep it that way.
- [ ] Keep the MIT copyright notice with every copy of the source.

## Windows signing

- [ ] Read `docs/CODE_SIGNING.md`. Use one publisher identity for every release.
- [ ] Apply to SignPath Foundation before paying for a certificate.
- [ ] Do not describe a release as signed until the signature is present and
      `Get-AuthenticodeSignature` returns `Valid`.
