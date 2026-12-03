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

  social: {
    instagramHandle: 'greendegree_',
    instagramHref:   'https://www.instagram.com/greendegree_/',
    /** Opens a DM thread with the account (Instagram app on phones, web otherwise). */
    instagramDmHref: 'https://ig.me/m/greendegree_',
  },
} as const;
