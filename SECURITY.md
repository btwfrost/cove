# Security policy

## Report a problem privately

Do not open a public issue for a security problem. Send it to
<support@covevoice.com> with the subject **Security**, or use the private
contact form at <https://covevoice.com/contact> and choose **Security**.

Include:

- what you found, and the address or feature it affects;
- the steps to reproduce it, with the smallest example you can;
- what an attacker could do with it;
- your name or handle if you want credit.

Do not access another person's account or data, do not change or delete data,
and do not run a denial-of-service test. Stop when you have enough to show the
problem. Good-faith research that follows these rules will not be treated as a
breach of the terms.

There is no paid bug bounty. The operator will confirm the report, fix what is
confirmed, and credit the reporter if they ask.

## Operator account recovery

The operator account has no public reset route. Recovery needs shell access to
a Cove machine. Read **[docs/OPERATOR_RECOVERY.md](docs/OPERATOR_RECOVERY.md)**
before you use it. The command accepts only `OPERATOR_USERNAME` (default
`hunter`), reads the password from stdin, deletes saved sessions and closes live
sockets on every machine when the machine bus is on.

## Supported version

The hosted service at <https://covevoice.com> and the latest release in this
repository receive fixes. Older self-hosted copies do not.

## What to expect

The operator aims to answer within 7 days. A serious problem that is being
exploited is handled before other work. Please leave time for a fix before you
publish details.
