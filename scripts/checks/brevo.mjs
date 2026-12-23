// Checks the Brevo API key, sender and (with BREVO_TEST_TO) one test email.
//
//   npm run check:brevo
//   BREVO_TEST_TO=you@example.org npm run check:brevo
//
// The key is never printed and the sender lists are not dumped. The same
// checks run in the "Set up Brevo email" GitHub workflow.
import {
  brevoApiKey,
  brevoErrorText,
  brevoRequest,
  senderReadyFromLists,
  sendBrevoEmail,
} from '../../server/brevo.mjs';

const API_KEY = brevoApiKey();
const FROM = String(process.env.MAIL_FROM ?? 'no-reply@covevoice.com').trim();
const FROM_NAME = String(process.env.MAIL_FROM_NAME ?? 'Cove').trim();
const TEST_TO = String(process.env.BREVO_TEST_TO ?? '').trim();

if (!API_KEY) {
  console.error('Missing BREVO_API_KEY.');
  process.exit(1);
}

let failed = false;

function fail(message) {
  failed = true;
  console.error(`FAIL ${message}`);
}

try {
  const account = await brevoRequest(API_KEY, '/account');
  if (!account.ok) {
    fail(`Brevo account check failed: ${brevoErrorText(account)}`);
  } else {
    console.log('ok   Brevo account answers');
  }

  const sendersResult = await brevoRequest(API_KEY, '/senders');
  const domainsResult = await brevoRequest(API_KEY, '/senders/domains');
  const senders =
    sendersResult.ok && Array.isArray(sendersResult.body?.senders)
      ? sendersResult.body.senders
      : null;
  const domains =
    domainsResult.ok && Array.isArray(domainsResult.body?.domains)
      ? domainsResult.body.domains
      : null;

  if (!senders) {
    fail(`Brevo senders check failed: ${brevoErrorText(sendersResult)}`);
  } else {
    const active = senders.filter((sender) => sender?.active === true).length;
    console.log(`ok   Brevo senders: ${senders.length} total, ${active} active`);
  }

  if (!domains) {
    console.log(`note sender domains check failed: ${brevoErrorText(domainsResult)}`);
  } else {
    const ready = domains.filter(
      (domain) => domain?.authenticated === true && domain?.verified === true,
    ).length;
    console.log(`ok   Brevo sender domains: ${domains.length} total, ${ready} authenticated and verified`);
  }

  const address = FROM.toLowerCase();
  const targetDomain = address.includes('@') ? address.split('@').pop() : '';
  if (senders) {
    const exact = senders.find(
      (sender) => String(sender?.email ?? '').trim().toLowerCase() === address,
    );
    console.log(
      `     ${FROM}: sender ${exact ? (exact.active === true ? 'active' : 'inactive') : 'not in the sender list'}`,
    );
  }
  if (domains && targetDomain) {
    const domain = domains.find(
      (row) => String(row?.domain_name ?? '').trim().toLowerCase() === targetDomain,
    );
    console.log(
      `     ${targetDomain}: ${
        domain
          ? `authenticated=${domain.authenticated === true} verified=${domain.verified === true}`
          : 'not in the domain list'
      }`,
    );
  }

  const ready = senderReadyFromLists(FROM, senders, domains);
  if (ready === true) {
    console.log(`ok   Brevo can send as ${FROM}`);
  } else if (ready === false) {
    fail(
      `Brevo cannot send as ${FROM}. Add it as an active sender, or authenticate and verify its domain.`,
    );
  } else {
    fail(`Could not check whether Brevo can send as ${FROM}.`);
  }

  if (TEST_TO) {
    const sent = await sendBrevoEmail(API_KEY, {
      from: FROM,
      fromName: FROM_NAME,
      to: TEST_TO,
      subject: 'Cove email test',
      text: 'This is a test email from Cove. Email now sends through Brevo.',
      html: '<p>This is a test email from Cove. Email now sends through Brevo.</p>',
    });
    if (!sent.ok) {
      fail(`Brevo test email failed: ${brevoErrorText(sent.error)}`);
    } else {
      console.log(`ok   Brevo accepted the test email (${sent.body?.messageId ?? 'no id'})`);
    }
  }
} catch (error) {
  fail(`Brevo check threw: ${error.message}`);
}

process.exit(failed ? 1 : 0);
