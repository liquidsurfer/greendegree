/**
 * Delivery zones for the greendegree shop.
 * Fees are charged in cents. Edit this file to change suburbs or prices.
 * The checkout API recomputes the fee from this list. A price sent by the
 * browser is ignored.
 */

export const arrivalLines = [
  'Orders go out Friday',
  'Collection in Kalk Bay',
  'Arrange for delivery within Cape Town',
  'Courier possible beyond',
];

export const deliveryConfig = {
  dispatchNote: arrivalLines[0],
  collection: {
    id: 'collection',
    label: arrivalLines[1],
    detail: 'Free. We confirm the exact spot when the piece is ready.',
    feeCents: 0,
  },
  bike: {
    id: 'bike',
    label: arrivalLines[2],
    zones: [
      {
        id: 'zone-a',
        label: 'Zone A — southern suburbs up to Constantia',
        feeCents: 10_000,
        suburbs: [
          'Kalk Bay', 'St James', 'Muizenberg', 'Lakeside', 'Marina da Gama',
          'Fish Hoek', 'Glencairn', 'Clovelly', "Simon's Town", 'Noordhoek',
          'Kommetjie', 'Scarborough', 'Sun Valley', 'Capri', 'Ocean View',
          'Masiphumelele', 'Tokai', 'Constantia', 'Bergvliet', 'Diep River',
          'Meadowridge', 'Kirstenhof', 'Steenberg', 'Retreat', 'Heathfield',
          'Westlake', 'Hout Bay',
        ],
      },
      {
        id: 'zone-b',
        label: 'Zone B — out to the CBD and Atlantic Seaboard',
        feeCents: 15_000,
        suburbs: [
          'Plumstead', 'Wynberg', 'Kenilworth', 'Claremont', 'Newlands',
          'Rondebosch', 'Rosebank', 'Mowbray', 'Observatory', 'Woodstock',
          'Salt River', 'Gardens', 'Cape Town CBD', 'Oranjezicht', 'Tamboerskloof',
          'Vredehoek', 'Higgovale', "Devil's Peak Estate", 'University Estate',
          'Walmer Estate', 'Green Point', 'Mouille Point', 'Three Anchor Bay',
          'Sea Point', 'Bantry Bay', 'Clifton', 'Camps Bay', 'Fresnaye',
          'Bakoven', 'Zonnebloem',
        ],
      },
      {
        id: 'zone-c',
        label: 'Zone C — further in Cape Town',
        feeCents: 20_000,
        suburbs: [
          'Pinelands', 'Maitland', 'Brooklyn', 'Kensington', 'Thornton',
          'Goodwood', 'Parow', 'Bellville', 'Boston', 'Durbanville',
          'Milnerton', 'Table View', 'Bloubergstrand', 'Century City', 'Edgemead',
          'Bothasig', 'Monte Vista', 'Plattekloof', 'Panorama', 'Brackenfell',
          'Kraaifontein', 'Kuils River', 'Eerste River', 'Athlone', 'Lansdowne',
          'Ottery', 'Grassy Park', 'Lotus River', 'Pelican Park', "Mitchells Plain",
          'Khayelitsha', 'Strandfontein', 'Nyanga', 'Gugulethu', 'Manenberg',
          'Hanover Park', 'Crawford', 'Rondebosch East', 'Wetton', 'Rylands',
          'Surrey Estate', 'Bridgetown', 'Bonteheuwel', 'Langa', 'Elsies River',
          'Bishop Lavis', 'Delft', 'Belhar', 'Blackheath',
        ],
      },
    ],
  },
  courier: {
    id: 'courier',
    label: arrivalLines[3],
    detail: 'A flat fee for anywhere the bike does not go.',
    feeCents: 15_000,
  },
};

export function normalisePlace(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function formatRands(cents) {
  const amount = Number(cents) / 100;
  const whole = Number.isInteger(amount);
  return `R ${amount.toLocaleString('en-ZA', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function zoneById(zoneId, config = deliveryConfig) {
  return config.bike.zones.find((zone) => zone.id === zoneId) || null;
}

export function matchSuburb(suburb, config = deliveryConfig) {
  const needle = normalisePlace(suburb);
  if (!needle) return null;
  for (const zone of config.bike.zones) {
    for (const name of zone.suburbs) {
      if (normalisePlace(name) === needle) {
        return { name, zoneId: zone.id, zoneLabel: zone.label, feeCents: zone.feeCents };
      }
    }
  }
  return null;
}

function cleanLine(value, max) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s+/g, ' ');
  if (text.length > max) return null;
  return text;
}

/** Server-side delivery quote. Client fees are not an input. */
export function quoteDelivery(input, config = deliveryConfig) {
  const method = input && typeof input === 'object' ? input.method : '';
  if (method === 'collection') {
    return {
      ok: true,
      method,
      zone: '',
      feeCents: config.collection.feeCents,
      label: config.collection.label,
      suburb: 'Kalk Bay',
      addressLine: '',
      city: 'Cape Town',
      postalCode: '',
    };
  }
  if (method === 'bike') {
    const suburb = matchSuburb(input.suburb, config);
    if (!suburb) return { ok: false, error: 'Choose a suburb for bike delivery' };
    const addressLine = cleanLine(input.addressLine, 120);
    if (!addressLine) return { ok: false, error: 'Add a street address for the bike delivery' };
    const postalCode = cleanLine(input.postalCode, 12);
    if (postalCode === null) return { ok: false, error: 'Check the postal code' };
    return {
      ok: true,
      method,
      zone: suburb.zoneId,
      feeCents: suburb.feeCents,
      label: `${config.bike.label} — ${suburb.zoneLabel}`,
      suburb: suburb.name,
      addressLine,
      city: 'Cape Town',
      postalCode,
    };
  }
  if (method === 'courier') {
    const addressLine = cleanLine(input.addressLine, 120);
    const suburb = cleanLine(input.suburb, 80);
    const city = cleanLine(input.city, 80);
    const postalCode = cleanLine(input.postalCode, 12);
    if (!addressLine || !suburb || !postalCode) {
      return { ok: false, error: 'Add a street address, suburb, and postal code for the courier' };
    }
    if (city === null) return { ok: false, error: 'Check the city' };
    return {
      ok: true,
      method,
      zone: '',
      feeCents: config.courier.feeCents,
      label: config.courier.label,
      suburb,
      addressLine,
      city,
      postalCode,
    };
  }
  return { ok: false, error: 'Choose how this piece should get to you' };
}

export function publicDeliveryConfig(config = deliveryConfig) {
  return {
    dispatchNote: config.dispatchNote,
    collection: {
      label: config.collection.label,
      detail: config.collection.detail,
      feeCents: config.collection.feeCents,
    },
    bike: {
      label: config.bike.label,
      zones: config.bike.zones.map((zone) => ({
        id: zone.id,
        label: zone.label,
        feeCents: zone.feeCents,
        suburbs: zone.suburbs,
      })),
    },
    courier: {
      label: config.courier.label,
      detail: config.courier.detail,
      feeCents: config.courier.feeCents,
    },
  };
}

/** Upcoming Friday in Cape Town, or today when today is Friday. */
export function comingFriday(now = new Date()) {
  const start = joburgParts(now);
  const noon = Date.UTC(Number(start.year), Number(start.month) - 1, Number(start.day), 10);
  for (let i = 0; i < 7; i += 1) {
    const day = new Date(noon + i * 86_400_000);
    const parts = joburgParts(day);
    if (parts.weekday === 'Fri') {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Africa/Johannesburg',
        weekday: 'long',
        day: 'numeric',
        month: 'long',
      }).format(day);
    }
  }
  return 'Friday';
}

function joburgParts(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || '';
  return { year: get('year'), month: get('month'), day: get('day'), weekday: get('weekday') };
}
