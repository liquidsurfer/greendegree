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

  social: {
    instagramHandle: 'greendegree_',
    instagramHref:   'https://www.instagram.com/greendegree_/',
    /** Opens a DM thread with the account (Instagram app on phones, web otherwise). */
    instagramDmHref: 'https://ig.me/m/greendegree_',
  },
} as const;
