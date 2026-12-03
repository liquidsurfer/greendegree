/**
 * Where contact-form messages go. One place for the server function, the
 * page's email fallback link, and the privacy page.
 *
 * Changing CONTACT_TO means FormSubmit emails a one-time activation link to
 * the new address on its first message. If FORMSUBMIT_TARGET is set, it must
 * be the alias for the new address (an old alias keeps the old destination).
 * Add addresses to CONTACT_CC to copy someone in.
 */
export const CONTACT_TO = 'hello@greendegree.org';
export const CONTACT_CC = [];

/** mailto: addressed to everyone above. */
export const CONTACT_MAILTO = `mailto:${[CONTACT_TO, ...CONTACT_CC].join(',')}`;
