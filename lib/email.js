/**
 * Transactional shop email.
 *
 * Uses the Cloudflare Email Sending binding named EMAIL when it is present.
 * Until greendegree.org is onboarded, sendMail returns not_configured and the
 * order still completes. Set SHOP_FROM_EMAIL and SHOP_OWNER_EMAIL on the Pages
 * project. See README.
 */

import { formatRands } from './delivery.js';

export function orderMessages(order) {
  const total = formatRands(order.total_cents);
  const delivery = deliveryLines(order);
  const customerText = [
    `Thank you, ${order.customer_name}.`,
    '',
    `Order ${order.order_number} is paid.`,
    order.item_title,
    `Total ${total}.`,
    ...delivery,
    '',
    'Orders go out on Fridays.',
    'Questions: anne@greendegree.org',
  ].join('\n');

  const ownerText = [
    `New paid order ${order.order_number}.`,
    order.item_title,
    `Total ${total}.`,
    '',
    order.customer_name,
    order.customer_email,
    order.customer_phone,
    ...delivery,
    order.notes ? `Note: ${order.notes}` : '',
  ].filter(Boolean).join('\n');

  const dispatchedText = order.delivery_method === 'collection'
    ? [
      `Order ${order.order_number} is ready to collect in Kalk Bay.`,
      order.item_title,
      'Orders go out on Fridays. This one is ready.',
      'We will confirm the exact spot if you need it: anne@greendegree.org',
    ].join('\n')
    : [
      `Order ${order.order_number} has been dispatched.`,
      order.item_title,
      ...delivery,
      '',
      'Orders go out on Fridays.',
    ].join('\n');

  return {
    customer: {
      to: order.customer_email,
      subject: `Order ${order.order_number} — green°`,
      text: customerText,
      html: paragraphs(customerText),
    },
    owner: {
      to: '',
      subject: `New order ${order.order_number} — ${order.item_title}`,
      text: ownerText,
      html: paragraphs(ownerText),
    },
    dispatched: {
      to: order.customer_email,
      subject: order.delivery_method === 'collection'
        ? `Ready to collect — ${order.order_number}`
        : `Dispatched — ${order.order_number}`,
      text: dispatchedText,
      html: paragraphs(dispatchedText),
    },
  };
}

export async function sendMail(env, message) {
  const from = (typeof env?.SHOP_FROM_EMAIL === 'string' && env.SHOP_FROM_EMAIL.trim())
    || 'anne@greendegree.org';
  const binding = env?.EMAIL;
  if (!binding || typeof binding.send !== 'function') {
    // TODO: Onboard greendegree.org on Cloudflare Email Sending and add a
    // send_email binding named EMAIL. Orders must not wait on this.
    console.error('email_not_configured', message.subject || 'shop');
    return { ok: false, reason: 'not_configured' };
  }
  try {
    const result = await binding.send({
      to: message.to,
      from: { email: from, name: 'green°' },
      replyTo: ownerAddress(env),
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
    return { ok: true, id: result?.messageId || '' };
  } catch (err) {
    console.error('email_failed', err?.code || 'send_failed', err?.message || 'send failed');
    return { ok: false, reason: 'send_failed' };
  }
}

export function refundDueMessage(order) {
  const text = [
    `Paid after the hold was released: ${order.order_number}.`,
    'The piece was not marked sold.',
    'Refund the payment in Yoco.',
    order.yoco_payment_id ? `Payment ${order.yoco_payment_id}` : '',
  ].filter(Boolean).join('\n');
  return {
    to: '',
    subject: `Refund due ${order.order_number}`,
    text,
    html: paragraphs(text),
  };
}

export function ownerAddress(env) {
  return (typeof env?.SHOP_OWNER_EMAIL === 'string' && env.SHOP_OWNER_EMAIL.trim())
    || 'anne@greendegree.org';
}

function deliveryLines(order) {
  const lines = [order.delivery_label || 'Delivery'];
  if (order.address_line) lines.push(order.address_line);
  const place = [order.suburb, order.city, order.postal_code].filter(Boolean).join(', ');
  if (place) lines.push(place);
  return lines;
}

function paragraphs(text) {
  return text.split('\n').map((line) => `<p>${escapeHtml(line) || '&nbsp;'}</p>`).join('');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}
