/**
 * Where contact-form messages go. One place for the server function, the
 * page's email fallback link, and the privacy page.
 *
 * To switch to hello@ once that mailbox exists:
 *   CONTACT_TO = 'hello@greendegree.org'
 *   CONTACT_CC = []            (or keep Anne/Cheryl copied)
 * Then activate hello@ with FormSubmit (it emails an activation link on the
 * first message) and, if FORMSUBMIT_TARGET is set, replace it with the alias
 * for hello@ (an alias for anne@ would keep sending to Anne).
 */
export const CONTACT_TO = 'anne@greendegree.org';
export const CONTACT_CC = ['cheryl@greendegree.org'];

/** mailto: addressed to everyone above. */
export const CONTACT_MAILTO = `mailto:${[CONTACT_TO, ...CONTACT_CC].join(',')}`;
