// The legal pages are written once and rendered both by the server and by the
// app fallback. Keep the support email as the official value here; each
// renderer replaces it for a self-hosted instance.

const UPDATED = '27 December 2026';

/** @typedef {{ title: string; intro: string; sections: { heading: string; body: string[] }[] }} LegalDoc */

/** @type {LegalDoc} */
const RULES = {
  title: 'Community rules',
  intro:
    'Cove is for talking and playing together. These rules keep it usable. Breaking them can cost you your account.',
  sections: [
    {
      heading: 'Do not post',
      body: [
        'Hate, threats, or calls for violence against a person or group.',
        'Harassment, stalking, doxxing, or another person’s private data.',
        'Sexual content, or any sexual content that involves minors. This is reported to the authorities.',
        'Spam, scams, phishing, malware, or mass advertising.',
        'Content that breaks the law where you live or where the server runs.',
        'Pictures of another person, or of someone’s private space, that they did not agree to share.',
      ],
    },
    {
      heading: 'Do not abuse the service',
      body: [
        'Do not break in, probe, flood, or overload Cove or other networks.',
        'Do not scrape the service or automate account creation.',
        'Do not get around a ban or a rate limit with a second account.',
        'Do not post or stream work you do not have permission to use.',
      ],
    },
    {
      heading: 'Voice',
      body: [
        'Do not record a call without telling everyone in the room.',
        'Do not use voice to harass anyone.',
      ],
    },
    {
      heading: 'Bots',
      body: [
        'A bot must show that it is a bot. Do not use one to pretend to be a person, a moderator, or Cove staff.',
        'The owner of a bot is responsible for its code, its token, its profile and everything it posts.',
        'Do not use a bot to spam, scrape, evade a rate limit or a ban, or send unwanted direct messages.',
      ],
    },
    {
      heading: 'Reporting',
      body: [
        'Use the Report button on a message, or report a person from Account settings.',
        'The operator of this instance reads every report. Each one is stored with the time and the reason you gave.',
        'Reports are private. The person you report is not told who reported them.',
        'Sending false reports breaks these rules.',
      ],
    },
  ],
};

/** @type {LegalDoc} */
const TERMS = {
  title: 'Terms of service',
  intro: `These terms cover your use of this Cove instance. By making an account you agree to them. Last updated ${UPDATED}.`,
  sections: [
    {
      heading: 'The service',
      body: [
        'Cove is a chat and voice service run by one operator. It is offered as it is, with no promise of uptime.',
        'The code is open source under the MIT licence. The licence covers the code, not the Cove name, logo, or the hosted service.',
      ],
    },
    {
      heading: 'Your account',
      body: [
        'You must be at least 13 years old, or the minimum age in your country if that is higher.',
        'Give true information, keep your password private, keep your email secure, and turn on two-factor if you can.',
        'You are responsible for what happens on your account. Tell the operator at once if someone else gets in.',
        'Your theme, background choices and server folders are saved to your account, so they appear on your other devices.',
        'Cove may send service email: sign-in codes, password reset codes, security notices, server invitations and paid-plan renewal reminders. These are not marketing messages.',
      ],
    },
    {
      heading: 'Your content',
      body: [
        'You keep ownership of what you write. You let the operator store it and show it to the people you send it to.',
        'You must have the right to post what you post, including every picture, banner and server icon you upload. Do not upload a picture you do not own or have permission to use.',
        'The operator may remove content, or close an account, that breaks the rules or the law.',
      ],
    },
    {
      heading: 'Plans, payments and refunds',
      body: [
        'Cove Free costs nothing. Cove Plus is US$5 a month and Cove Pro is US$10 a month. Prices are in US dollars. Tax is added or included as shown at checkout.',
        'A paid plan renews automatically every month until you cancel. Stripe processes the payment. Cove stores the plan, the renewal date and Stripe customer and subscription ids. Cove never sees or stores your card number.',
        'Cove sends a reminder email before a paid plan renews. The reminder names the renewal date and the price. You can cancel before that date.',
        'You can cancel at any time from the billing page. The plan stays active until the end of the period you paid for, then returns to Free. A plan change can take effect at once, with a prorated charge or credit from Stripe.',
        'Payments are final and are not refunded, including for an unused part of a period, except where the law requires a refund. A donation is a one-time gift and is not refunded, except where the law requires it.',
        'If you delete your account, a paid plan ends at once and the unused part is not refunded, except where the law requires a refund.',
        'The operator may change a price for a future period. The new price is shown before it takes effect, and you can cancel first. A chargeback or payment reversal can pause the paid plan and its limits until the balance is paid.',
        'Nothing in this section removes a refund or other right that consumer law gives you and that cannot be excluded.',
      ],
    },
    {
      heading: 'Bots and automation',
      body: [
        'You may make a bot and give it a profile, a picture, a banner and a bio. A bot is an account controlled by its owner, and the owner is responsible for what it says and does.',
        'Keep a bot token private. A token acts as the bot, and anyone who has it can post as the bot until you rotate or delete it.',
        'A bot must not pretend to be a person, a moderator, Cove staff, or another user. Do not use one to evade a ban, a rate limit or a block.',
        'The bot API may be rate-limited, changed or stopped. Do not use it to scrape the service or to send bulk unsolicited messages.',
        'Bot profiles are public to the people who can see the bot. Upload only a picture or banner you have the right to use.',
      ],
    },
    {
      heading: 'Analytics',
      body: [
        'Cove loads a privacy-friendly analytics script from stats.pastesite.com to count page views and understand which pages are used. It sets no cookies, does not follow you across other sites and is not used for advertising.',
        'The privacy notice explains what the analytics service records and how to block it.',
      ],
    },
    {
      heading: 'Acceptable use',
      body: [
        'The community rules are part of these terms.',
        'Do not attack the service, other users, or the network it runs on.',
        'Do not use Cove for illegal activity.',
      ],
    },
    {
      heading: 'Copyright and illegal content',
      body: [
        'Post only content you own or have permission to use. This includes pictures, banners, server icons, bots and streamed media.',
        'To report copyright infringement or other illegal content, use the contact page or write to support@covevoice.com. Include the address of the content, what it is, and why you say it is unlawful. For copyright, also say what work you own and how the content uses it.',
        'The operator may remove or disable content while a report is checked. Accounts that repeatedly post infringing content may be closed.',
        'Knowingly false or abusive reports break these rules and may end the reporting account.',
      ],
    },
    {
      heading: 'Security',
      body: [
        'Do not probe, scan, flood or break into Cove, its users or its providers. If you find a security problem, report it privately through the contact page instead of using it.',
        'The operator may remove a message, restrict an account or block an address to protect the service and the people on it.',
      ],
    },
    {
      heading: 'Password and email',
      body: [
        'A password reset needs a valid code sent to the verified email on the account. The code expires after 15 minutes and can be used once.',
        'Changing your password signs out every old session. Keep the new password private.',
        'If you no longer control the email on your account, contact the operator from the contact page.',
      ],
    },
    {
      heading: 'Ending your use',
      body: [
        'You may stop using Cove at any time. You can delete your account in Account settings, or ask the operator to delete it through the contact page. Your profile, messages and sign-in data go with it. Reports you sent are deleted too. A report about the account may stay as a safety record, without a public profile.',
        'The operator may suspend or close an account that breaks these terms, with or without notice when other people are at risk.',
      ],
    },
    {
      heading: 'Limits of responsibility',
      body: [
        'The service is provided “as is”. As far as the law allows, the operator is not liable for lost data, lost messages, or damage from using Cove.',
        'Voice normally runs peer to peer. If two browsers cannot make a direct path, an encrypted TURN relay passes the packets. If the operator turns on a voice server (an SFU), each browser sends encrypted audio to it and it forwards the audio to the people in the call. The server does not record the audio, and the operator does not control the network path.',
        'Nothing here removes rights you have under consumer law that cannot be excluded.',
      ],
    },
    {
      heading: 'Changes and law',
      body: [
        'These terms can change. A change is shown on this page with a new date. For a material change, the operator will also post a notice on this page or email account holders at least 14 days before it takes effect, except where a legal or security reason needs a faster change. If you keep using Cove after the change takes effect, you accept it.',
        'If one part of these terms cannot be enforced, the other parts still apply.',
        'The official Cove service at covevoice.com is operated by Hunter in Ohio, United States. A self-hosted instance is operated by the person who runs it.',
        'The official Cove service follows the law of the State of Ohio, United States, without removing rights your local consumer law gives you. A self-hosted instance follows the law that applies to its operator.',
        'For the official Cove service, the state and federal courts in Ohio, United States, hear disputes about these terms.',
        'Questions or complaints: use the contact page or write to support@covevoice.com.',
      ],
    },
  ],
};

/** @type {LegalDoc} */
const PRIVACY = {
  title: 'Privacy notice',
  intro: `This page says what Cove stores, why, and how to get it removed. Last updated ${UPDATED}.`,
  sections: [
    {
      heading: 'What we store',
      body: [
        'Account: username, display name, email address, a bcrypt hash of your password (never the password itself), avatar colour, status, accent colour, bio, your appearance choice (theme, background link and dim level) and your server folders and server order, and — if you turn it on — your two-factor secret and hashed two-factor recovery codes.',
        'Account recovery: hashed single-use recovery codes and the time the set was made. The codes themselves are not stored.',
        'Email security: a hashed sign-in or password-reset code, its expiry time and the number of wrong tries. The code itself is not stored.',
        'Content: your messages, reactions, polls, servers, channels and roles; friend requests, direct messages, blocks, read state, saved messages, drafts, scheduled messages, notification choices and voice room joins; and server content such as invite codes, onboarding rules and answers, join requests, welcome settings, events and RSVPs, AutoMod rules, templates, webhooks, audit logs, custom emoji, stickers and soundboard clips.',
        'Server invitations: the email address, server, invite code, who sent it, when it was sent, and whether it was accepted. Accepted invitations stay in the server history until the server is deleted.',
        'Bots: a bot is an account with a profile picture, banner, bio, owner, server list, scopes, a hash of its token, and the time it was last used. The token itself is not stored.',
        'Safety: reports you send, with the reason, the time, the ids involved, any message snapshot saved with the report and the operator’s private follow-up note, plus private messages you send the operator from the contact page.',
        'Pictures and files: your profile picture, banner, background picture, bot pictures, server icons and banners, custom emoji, stickers, soundboard clips, and the pictures, clips or files you send in messages and direct messages. The site makes a small copy for the avatar and the banner, and keeps GIFs as they are so they stay animated. These bytes sit in Postgres or in the operator’s private object storage (Cloudflare R2 on the official instance), and the app serves them after a permission check.',
        'Sign-in: a random session token in a cookie, a short device label (such as a browser and operating system), the last active time, the time of recent sign-ins shown on the devices page, and the browser or phone push subscription keys when notices are on. Cove does not keep your IP address with these.',
        'Billing: your plan, renewal date, Stripe customer and subscription ids, the time of the last renewal reminder, and the plan terms version and time you accepted it. Stripe handles the card, and Cove does not store the card number.',
        'Donations: the amount, currency, date, Stripe checkout session id and status. A donation record is kept after account deletion but is no longer linked to you.',
      ],
    },
    {
      heading: 'What we do not store',
      body: [
        'Voice audio. In a peer-to-peer call it travels between the browsers in a room, and a TURN relay only passes encrypted packets without recording them. If the operator turns on a voice server (an SFU), each browser sends encrypted audio to it and it forwards the audio to the people in the call. The server does not record the audio and Cove does not store voice audio.',
        'Your password in readable form. It cannot be read back, only compared.',
        'Your card number or security code. Stripe takes the payment and keeps the card details. Cove keeps only the plan and Stripe ids.',
      ],
    },
    {
      heading: 'Why we use it',
      body: [
        'To run the service: show your messages, keep you signed in, let friends find you by username, and send server invitations by email.',
        'To protect your account: send sign-in and password-reset codes to your verified email, and warn you when the password changes.',
        'To run bots: let a bot sign in with its token, show its profile, and let its owner see when it was last used.',
        'To keep people safe: catch spam and abuse, act on reports, and stop attacks with rate limits and a bot check.',
        'To run a paid plan: take the monthly payment through Stripe, show your plan and renew or cancel it, and remind you before it renews.',
        'To record a donation and keep the accounts.',
        'To see which pages people use: Cove loads Umami analytics from stats.pastesite.com. It records page views with the page address, referring page, browser, device type and approximate location from the request. We use the totals to improve the site. It is not used for advertising.',
        'We do not sell your data and we run no advertising.',
      ],
    },
    {
      heading: 'Who can see it',
      body: [
        'Your profile picture, banner, bot profile pictures and server icons are shown to anyone who can see you, the bot or the server. Each one sits behind a long random link, so it cannot be found by guessing or by searching.',
        'Your email address is not shown on your profile and is not given to other users. The operator and the mail provider use it to send service email.',
        'Your contact messages go to the operator only. They are never shown on your profile or to another user.',
      ],
    },
    {
      heading: 'Who processes it',
      body: [
        'Depending on how this instance is run, these services may process data: Cloudflare (DNS, the CDN, the Turnstile bot check, R2 object storage for pictures and files, an optional TURN relay and Email Routing for the support address), Fly.io or another host (the app server), a PostgreSQL database provider, Brevo (email), Stripe (payments and invoices), Google Fonts (font files), Umami analytics (stats.pastesite.com or the operator’s analytics host), and a LiveKit or other SFU voice server if the operator turns one on.',
        'The operator of this instance can name the exact providers and data locations.',
      ],
    },
    {
      heading: 'How long',
      body: [
        'Messages stay until you delete them, until the server’s old-message limit removes them, or until your account or the server that holds them is deleted.',
        'Bot messages stay under the same rule, and deleting a bot keeps them under its last display name. A bot token stops working when it is rotated; deleting the bot removes its token hash, bio, pictures and server memberships.',
        'Sessions expire after 30 days, or as soon as you sign out. Sign-in history older than 30 days is removed on the next sign-in. Push subscriptions are removed when you turn notices off, when the push service rejects the endpoint, or when the account is deleted.',
        'Reports are kept as a safety record, so a pattern of abuse can be seen. Reports you sent are deleted with your account.',
        'Expired sessions and login challenges are removed automatically. A sign-in or reset code stops working when it expires, and its row is deleted or replaced on the next use or request.',
        'Password-reset codes expire after 15 minutes. A used code is deleted at once.',
        'Deleting an account cancels a paid plan at Stripe first. Stripe keeps invoices and payment records for as long as tax and accounting law requires. Cove deletes its own copy of the plan when the account is deleted. A donation record keeps its amount, date, currency and status without your account link for as long as tax and accounting law requires.',
      ],
    },
    {
      heading: 'Your choices',
      body: [
        'You can change your display name, bio, email, password and colours at any time in Account settings. You can change a bot you own from the Bots page, or with its token.',
        'You can delete a bot you own. That revokes its token, removes it from its servers, and removes its bio and pictures. Its old messages stay, shown with the name they were sent under.',
        'You can turn two-factor on or off, and see your two-factor recovery codes when you set it up.',
        'You can make a set of account recovery codes in Account settings. They work once and are replaced when you make a new set.',
        'Analytics is only used for site totals. If you do not want the analytics script to load, block stats.pastesite.com with your browser’s tracking protection or an extension. The app still works.',
        'You can download a copy of your profile, servers and messages in Account settings, and delete your account there. For another copy or a data request, use the contact page and pick “Privacy”, or write to support@covevoice.com. Requests sent to the operator are done within 30 days.',
        'You may ask to correct your email or other account data. You may also complain to the data-protection authority where you live.',
      ],
    },
    {
      heading: 'Cookies and children',
      body: [
        'Cove sets one cookie: the session cookie. It is HttpOnly, SameSite=Lax, and Secure on https. The Umami analytics script does not set cookies and does not follow you across other sites.',
        'The Turnstile widget, when the operator enables it, may set its own cookie on the sign-up and sign-in pages to tell people from bots.',
        'Cove is not for children under 13. If you believe a child made an account, report it and it will be closed.',
      ],
    },
    {
      heading: 'Where the data is',
      body: [
        'This instance keeps its data where its operator runs it. The operator can tell you the country and the provider.',
        'By using Cove you agree that your data may be handled outside your own country, with the safeguards these providers offer.',
        'You may ask for a copy of your data, or for it to be corrected or deleted.',
        'The controller for the official instance is its operator, Hunter, in Ohio, United States. A self-hosted instance is controlled by the person who runs it, named on its contact page. Use the contact page or write to support@covevoice.com for privacy requests.',
      ],
    },
  ],
};

/** @type {Record<string, LegalDoc>} */
export const LEGAL_DOCS = Object.freeze({
  '/terms': TERMS,
  '/privacy': PRIVACY,
  '/rules': RULES,
});
