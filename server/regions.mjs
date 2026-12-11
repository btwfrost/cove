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

const BLURBS = {
  lhr: 'Europe, the Middle East and Africa',
  fra: 'Europe, the Middle East and Africa',
  ams: 'Europe, the Middle East and Africa',
  cdg: 'Europe, the Middle East and Africa',
  mad: 'Europe, the Middle East and Africa',
  arn: 'Europe, the Middle East and Africa',
  otp: 'Europe, the Middle East and Africa',
  waw: 'Europe, the Middle East and Africa',
  iad: 'North and South America',
  ewr: 'North and South America',
  ord: 'North and South America',
  dfw: 'North and South America',
  lax: 'North and South America',
  sjc: 'North and South America',
  sea: 'North and South America',
  mia: 'North and South America',
  phx: 'North and South America',
  yyz: 'North and South America',
  gru: 'North and South America',
  gig: 'North and South America',
  bog: 'North and South America',
  scl: 'North and South America',
  qro: 'North and South America',
  sin: 'Asia and Oceania',
  nrt: 'Asia and Oceania',
  hkg: 'Asia and Oceania',
  syd: 'Asia and Oceania',
  bom: 'Asia and Oceania',
  jnb: 'Africa',
};

/** Which part of the world a place serves, in plain words. */
export function regionBlurb(code) {
  return BLURBS[clean(code)] ?? 'A machine near you';
}

export function regionName(code) {
  const key = clean(code);
  return NAMES[key] ?? (key ? key.toUpperCase() : '');
}

/** The machine that is answering right now. Empty in a local run. */
export function ownRegion() {
  return clean(process.env.FLY_REGION);
}

/** Public list for the landing page and the status API. No hostnames. */
/** "London, Virginia and Singapore", for a sentence. */
export function regionSentence() {
  const names = REGION_CODES.map(regionName);
  if (names.length === 0) return 'several places';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function regionList() {
  const here = ownRegion();
  return REGION_CODES.map((code) => ({
    code,
    name: regionName(code),
    here: code === here,
  }));
}
