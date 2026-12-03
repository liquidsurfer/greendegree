export const brand = {
  name:    'green°',
  domain:  'greendegree.org',
  siteUrl: 'https://greendegree.org',

  email: {
    anne:   'anne@greendegree.org',
    cheryl: 'cheryl@greendegree.org',
    /** mailto: href that opens a compose window addressed to both */
    contactHref: 'mailto:anne@greendegree.org,cheryl@greendegree.org',
    /** Display label used in body copy */
    contactLabel: 'anne@greendegree.org',
    /** Privacy questions and data requests (see, correct, delete). Used on /privacy only. */
    privacy:     'support@greendegree.org',
    privacyHref: 'mailto:support@greendegree.org',
  },

  /** SnapScan pay link, decoded from src/assets/images/snapscan-qr.png.
   *  Opens the SnapScan app on a phone. The QR image stays the source of truth:
   *  if the QR is ever replaced, decode the new one and update this. */
  snapscanUrl: 'https://pos.snapscan.io/qr/irhy7PWk',

  /** Bank transfer (EFT) details shown on /donate. From Anne only.
   *  Any value still starting with "[TO WRITE" renders as-is, without a copy button. */
  bankTransfer: {
    bank:          '[TO WRITE: bank]',
    accountName:   '[TO WRITE: account name]',
    accountNumber: '[TO WRITE: account number]',
    branchCode:    '[TO WRITE: branch code]',
    reference:     '[TO WRITE: reference, e.g. "donate" + your surname]',
    /** Where donors send proof of payment for a receipt. Anne to confirm (suggested: anne@greendegree.org). */
    receiptEmail:  '[TO WRITE: address]',
  },

  social: {
    instagramHandle: 'greendegree_',
    instagramHref:   'https://www.instagram.com/greendegree_/',
    /** Opens a DM thread with the account (Instagram app on phones, web otherwise). */
    instagramDmHref: 'https://ig.me/m/greendegree_',
  },
} as const;
