/**
 * The HTML part of the contact-form email that goes to the team inbox.
 *
 * Email-safe on purpose: table layout, inline styles, system fonts, no
 * images, no remote assets, no tracking. Every colour is set explicitly
 * (background and text together) so dark-mode clients that recolour one
 * cannot leave the other unreadable, and nothing relies on colour alone:
 * labels are words, the button has a border.
 *
 * Every value the visitor typed goes through escapeHtml before it lands in
 * the markup, including inside the mailto href.
 */

// Palette: seed paper + forest ink, from src/styles/global.css.
const C = {
  bg: '#E8ECD6', // --color-bg
  tint: '#D9E0C6', // --color-bg-tint
  card: '#F4F6EA', // a step lighter than bg, for the message itself
  ink: '#152218', // --color-ink
  inkSoft: '#464B43', // --color-ink-soft
  inkFaint: '#5D6258', // --color-ink-faint
  rule: '#C6CCB7', // --color-rule
  lime: '#A5C961', // --color-lime
  denim: '#3D5B88', // --color-denim
};

const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const SERIF = "Georgia, 'Times New Roman', Times, serif";

/** The timezone the team reads in. */
const TIME_ZONE = 'Africa/Johannesburg';

// Zero-width and bidi-control characters: they can make a name or address
// display as something it is not. Same set the subject line strips.
const INVISIBLE_RE = /[\u0080-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Escape text for HTML element content and quoted attribute values. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escaped, one line, with invisible characters removed. */
function inline(value) {
  return escapeHtml(String(value ?? '').replace(INVISIBLE_RE, '').replace(/\s+/g, ' ').trim());
}

/** Escaped message body. Line breaks are kept as <br>, nothing else is markup. */
export function messageToHtml(value) {
  return String(value ?? '')
    .replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n')
    .split('\n')
    .map(escapeHtml)
    .join('<br>\n');
}

/**
 * A mailto: link to the visitor, escaped for use inside href="...".
 * Every part is percent-encoded, so nothing can add headers (cc, bcc, body)
 * or break out of the URL, and the scheme is fixed.
 */
export function replyHref(email, subject) {
  const to = encodeURIComponent(String(email ?? '').replace(/\s/g, '')).replace(/%40/g, '@');
  const query = subject ? `?subject=${encodeURIComponent(`Re: ${subject}`)}` : '';
  return escapeHtml(`mailto:${to}${query}`);
}

/** "5 December 2026, 14:32 SAST". */
export function formatSentAt(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return `${day}, ${time} SAST`;
}

/**
 * Build the HTML document. Takes the already header-safe name, email and
 * subject plus the raw message; escapes all of them here.
 */
export function buildContactHtml({ name, email, subject, message, sentAt }) {
  const n = inline(name);
  const e = inline(email);
  const s = inline(subject);
  const href = replyHref(email, subject);
  const when = escapeHtml(formatSentAt(sentAt));
  const preview = inline(String(message ?? '').slice(0, 120));

  const label = `font-family:${SANS};font-size:11px;line-height:16px;letter-spacing:0.08em;text-transform:uppercase;color:${C.inkSoft};`;
  const value = `font-family:${SANS};font-size:16px;line-height:24px;color:${C.ink};`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${s}</title>
</head>
<body style="margin:0;padding:0;background-color:${C.bg};color:${C.ink};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.bg};font-size:1px;line-height:1px;">${n}: ${preview}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.bg}" style="background-color:${C.bg};">
<tr>
<td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">

<tr>
<td style="padding:0 0 24px 0;font-family:${SERIF};font-size:22px;line-height:28px;font-weight:bold;color:${C.ink};">green&deg;</td>
</tr>

<tr>
<td style="padding:0 0 6px 0;${label}">New message from the contact form</td>
</tr>
<tr>
<td style="padding:0 0 24px 0;font-family:${SERIF};font-size:24px;line-height:32px;color:${C.ink};word-break:break-word;">${s}</td>
</tr>

<tr>
<td bgcolor="${C.tint}" style="background-color:${C.tint};border-left:3px solid ${C.denim};padding:16px 20px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="${label}">From</td></tr>
<tr><td style="padding:0 0 12px 0;${value}word-break:break-word;">${n}</td></tr>
<tr><td style="${label}">Email</td></tr>
<tr><td style="${value}word-break:break-all;"><a href="${href}" style="color:${C.denim};text-decoration:underline;">${e}</a></td></tr>
</table>
</td>
</tr>

<tr>
<td style="padding:24px 0 0 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr>
<td bgcolor="${C.card}" style="background-color:${C.card};border:1px solid ${C.rule};padding:20px;${value}word-break:break-word;">${messageToHtml(message)}</td>
</tr>
</table>
</td>
</tr>

<tr>
<td style="padding:24px 0 32px 0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0">
<tr>
<td bgcolor="${C.lime}" style="background-color:${C.lime};border:1px solid ${C.ink};border-radius:999px;">
<a href="${href}" style="display:inline-block;padding:12px 24px;font-family:${SANS};font-size:15px;line-height:20px;font-weight:600;color:${C.ink};text-decoration:none;border-radius:999px;">Reply to ${n}</a>
</td>
</tr>
</table>
</td>
</tr>

<tr>
<td style="border-top:1px solid ${C.rule};padding:16px 0 0 0;font-family:${SANS};font-size:13px;line-height:20px;color:${C.inkFaint};">
Sent ${when} via the contact form on greendegree.org.<br>
Replying to this email also goes straight to ${n}.
</td>
</tr>

</table>
</td>
</tr>
</table>
</body>
</html>
`;
}
