/**
 * Where contact-form messages go. One place for the server function, the
 * page's email fallback link, and the privacy page.
 *
 * Messages are sent through Resend from CONTACT_FROM, whose domain
 * (mail.greendegree.org) is verified in Resend. CONTACT_TO can be any inbox;
 * if it is a Google Group, the group must accept posts from outside.
 * Add addresses to CONTACT_CC to copy someone in.
 */
export const CONTACT_TO = 'hello@greendegree.org';
export const CONTACT_CC = [];

/** Sender. Must stay on the verified domain or Resend refuses (403). */
export const CONTACT_FROM = 'greendegree website <contact@mail.greendegree.org>';

/** mailto: addressed to everyone above. */
export const CONTACT_MAILTO = `mailto:${[CONTACT_TO, ...CONTACT_CC].join(',')}`;
