export const brand = {
  name:    'green°',
  domain:  'greendegree.org',
  siteUrl: 'https://greendegree.org',

  email: {
    // Role addresses only. Never put a person's own address on the public site.
    /** General enquiries. Contact-form delivery is set separately in lib/contact-recipients.js. */
    hello:       'hello@greendegree.org',
    helloHref:   'mailto:hello@greendegree.org',
    /** Privacy questions and data requests (see, correct, delete). */
    support:     'support@greendegree.org',
    supportHref: 'mailto:support@greendegree.org',
    /** Orders. Not shown anywhere yet; use only on pages that are about orders. */
    orders:      'orders@greendegree.org',
    ordersHref:  'mailto:orders@greendegree.org',
  },

  /** SnapScan pay link, decoded from src/assets/images/snapscan-qr.png.
   *  Opens the SnapScan app on a phone. The QR image stays the source of truth:
   *  if the QR is ever replaced, decode the new one and update this. */
  snapscanUrl: 'https://pos.snapscan.io/qr/irhy7PWk',

  /** Bank transfer (EFT) details shown on /donate. From Anne only. */
  bankTransfer: {
    bank:          'Standard Bank',
    accountName:   'Greendegree',
    accountNumber: '04 568 422 7',
    /** Standard Bank universal branch code. TODO: confirm with Anne against her statement before launch. */
    branchCode:    '051001',
    reference:     'Use your name as the reference',
  },

  social: {
    instagramHandle: 'greendegree_',
    instagramHref:   'https://www.instagram.com/greendegree_/',
    /** Opens a DM thread with the account (Instagram app on phones, web otherwise). */
    instagramDmHref: 'https://ig.me/m/greendegree_',
  },
} as const;
