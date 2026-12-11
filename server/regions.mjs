// Where the app runs. A small static list, not a database call: the landing
// page and the status page must answer fast on every machine.
//
// Fly gives each machine FLY_REGION. COVE_REGIONS says which places the
// deployment covers, so the pages can name them without asking Fly.

const NAMES = {
  lhr: 'London',
  iad: 'Virginia',
  ewr: 'New Jersey',
  ord: 'Chicago',
  dfw: 'Dallas',
  lax: 'Los Angeles',
  sjc: 'San Jose',
  sea: 'Seattle',
  mia: 'Miami',
  phx: 'Phoenix',
  yyz: 'Toronto',
  fra: 'Frankfurt',
  ams: 'Amsterdam',
  cdg: 'Paris',
  mad: 'Madrid',
  arn: 'Stockholm',
  otp: 'Bucharest',
  waw: 'Warsaw',
  sin: 'Singapore',
  nrt: 'Tokyo',
  hkg: 'Hong Kong',
  syd: 'Sydney',
  bom: 'Mumbai',
  gru: 'São Paulo',
  gig: 'Rio de Janeiro',
  bog: 'Bogotá',
  scl: 'Santiago',
  qro: 'Querétaro',
  jnb: 'Johannesburg',
};

function clean(code) {
  return String(code ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 12);
}

/** The places this deployment lists, in the order the operator wrote them. */
export const REGION_CODES = [
  ...new Set(
    String(process.env.COVE_REGIONS ?? 'lhr,iad,sin')
      .split(',')
      .map(clean)
      .filter(Boolean),
  ),
];

export function regionName(code) {
  const key = clean(code);
  return NAMES[key] ?? (key ? key.toUpperCase() : '');
}

/** The machine that is answering right now. Empty in a local run. */
export function ownRegion() {
  return clean(process.env.FLY_REGION);
}

/** Public list for the landing page and the status API. No hostnames. */
export function regionList() {
  const here = ownRegion();
  return REGION_CODES.map((code) => ({
    code,
    name: regionName(code),
    here: code === here,
  }));
}
