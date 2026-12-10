/**
 * Famba — geography for Zimbabwe.
 *
 * The AI cannot "see" a location, so this module gives it a memory: a gazetteer
 * of suburbs, landmarks and road names with real coordinates, plus the maths to
 * turn two of them into a distance, an ETA and a fair fare.
 *
 * Why a local gazetteer instead of a geocoding API?
 *   - It works with no internet, no API key and no per-request cost.
 *   - It understands how people actually type: "kuAvondale", "Sam Levy", "CBD",
 *     "corner Samora and Nyerere", "Eastgate".
 *   - It is instant. A WhatsApp reply must land in under a second.
 * A live GPS pin shared in WhatsApp is always preferred when available; the
 * gazetteer is the fallback that makes natural language work.
 */
'use strict';

const EARTH_KM = 6371.0088;

/* ------------------------------------------------------------------ cities */

const CITIES = {
  harare: { name: 'Harare', lat: -17.8292, lng: 31.0522, bbox: [-18.10, -17.60, 30.65, 31.35] },
  bulawayo: { name: 'Bulawayo', lat: -20.1500, lng: 28.5833, bbox: [-20.30, -20.00, 28.40, 28.75] },
  mutare: { name: 'Mutare', lat: -18.9707, lng: 32.6709, bbox: [-19.10, -18.85, 32.55, 32.80] },
  gweru: { name: 'Gweru', lat: -19.4500, lng: 29.8167, bbox: [-19.55, -19.35, 29.70, 29.95] },
  masvingo: { name: 'Masvingo', lat: -20.0667, lng: 30.8333, bbox: [-20.15, -19.98, 30.75, 30.92] },
  vicfalls: { name: 'Victoria Falls', lat: -17.9333, lng: 25.8333, bbox: [-18.00, -17.87, 25.75, 25.92] },
  chinhoyi: { name: 'Chinhoyi', lat: -17.3667, lng: 30.2000, bbox: [-17.43, -17.30, 30.13, 30.27] },
  kwekwe: { name: 'Kwekwe', lat: -18.9333, lng: 29.8167, bbox: [-19.00, -18.87, 29.75, 29.89] },
  marondera: { name: 'Marondera', lat: -18.1833, lng: 31.5500, bbox: [-18.25, -18.12, 31.47, 31.63] },
  chitungwiza: { name: 'Chitungwiza', lat: -18.0127, lng: 31.0756, bbox: [-18.06, -17.97, 31.03, 31.12] },
};

/* --------------------------------------------------------------- gazetteer */
// [ name, lat, lng, city, aliases ]
const PLACES = [
  /* ---------------- Harare suburbs ---------------- */
  ['CBD', -17.8292, 31.0522, 'harare', ['city centre', 'city center', 'town', 'downtown', 'centre', 'center', 'harare cbd', 'mudhorobha']],
  ['Avondale', -17.7975, 31.0389, 'harare', ['avondale shops', 'avondale shopping centre', 'kuavondale']],
  ['Borrowdale', -17.7469, 31.0886, 'harare', ['borrowdale village', 'ku borrowdale']],
  ['Borrowdale Brooke', -17.7400, 31.1000, 'harare', ['brooke', 'borrowdale brook']],
  ['Mount Pleasant', -17.7667, 31.0333, 'harare', ['mt pleasant', 'mount pleasant heights']],
  ['Belgravia', -17.8000, 31.0500, 'harare', ['belgravia shops']],
  ['Milton Park', -17.8050, 31.0560, 'harare', ['milton']],
  ['Avenues', -17.8150, 31.0480, 'harare', ['the avenues', 'avenue']],
  ['Eastlea', -17.8230, 31.0700, 'harare', ['east lea']],
  ['Greendale', -17.8167, 31.1333, 'harare', ['greendale shops']],
  ['Chisipite', -17.7833, 31.1000, 'harare', ['chisipiti', 'chisi']],
  ['Highlands', -17.7900, 31.0900, 'harare', ['highlands park']],
  ['Msasa', -17.8333, 31.1333, 'harare', ['msasa industrial', 'msasa shops']],
  ['Workington', -17.8500, 31.0000, 'harare', ['workington industrial']],
  ['Waterfalls', -17.8833, 31.0333, 'harare', ['waterfalls shops', 'waterfalls south']],
  ['Hatfield', -17.8667, 31.0833, 'harare', ['hatfield shops']],
  ['Glen View', -17.9167, 30.9833, 'harare', ['glenview', 'glen view 1', 'glen view 2', 'glen view 3', 'glen view 4', 'glen view 7', 'glen view 8']],
  ['Budiriro', -17.9000, 30.9500, 'harare', ['budiriro 1', 'budiriro 2', 'budiriro 5']],
  ['Kuwadzana', -17.8833, 30.9167, 'harare', ['kuwadzana 1', 'kuwadzana 2', 'kuwadzana 3', 'kuwadzana 4', 'kuwadzana extension']],
  ['Warren Park', -17.8333, 30.9667, 'harare', ['warren park 1', 'warren park 2', 'warren park 3']],
  ['Mabelreign', -17.8000, 30.9833, 'harare', ['mabelreign shops', 'mabel reign']],
  ['Marlborough', -17.7667, 30.9833, 'harare', ['marlborough shops']],
  ['Emerald Hill', -17.7833, 31.0167, 'harare', ['emerald hill shops']],
  ['Vainona', -17.7500, 31.0333, 'harare', ['vainona shops']],
  ['Ruwa', -17.8894, 31.2450, 'harare', ['ruwa town', 'ruwa park']],
  ['Epworth', -17.8931, 31.1472, 'harare', ['epworth overspill', 'overspill']],
  ['Mabvuku', -17.8167, 31.1667, 'harare', ['mabvuku shops']],
  ['Tafara', -17.8167, 31.1833, 'harare', ['tafara 1', 'tafara 2']],
  ['Kambuzuma', -17.8500, 30.9833, 'harare', ['kambuzuma 1', 'kambuzuma 2', 'kambuzuma 3', 'kambuzuma 4', 'kambuzuma 5']],
  ['Mufakose', -17.8667, 30.9500, 'harare', ['mufakose 1', 'mufakose 2']],
  ['Dzivarasekwa', -17.8500, 30.9333, 'harare', ['dzivarasekwa 1', 'dzivarasekwa 2', 'dzivarasekwa 3', 'dzivaresekwa', 'dz']],
  ['Southerton', -17.8500, 31.0167, 'harare', ['southerton industrial']],
  ['Willowvale', -17.8667, 31.0167, 'harare', ['willowvale industrial', 'willow vale']],
  ['Lochinvar', -17.8833, 31.0000, 'harare', ['lochinvar shops']],
  ['Westgate', -17.8000, 30.9667, 'harare', ['westgate mall', 'westgate shopping centre']],
  ['Bluff Hill', -17.7833, 30.9833, 'harare', ['bluffhill']],
  ['Belvedere', -17.8167, 31.0000, 'harare', ['belvedere shops', 'belvedere north']],
  ['Ardbennie', -17.8333, 31.0167, 'harare', ['ardbennie industrial']],
  ['Prospect', -17.7833, 31.0333, 'harare', ['prospect shops']],
  ['Kensington', -17.7833, 31.0500, 'harare', ['kensington shops']],
  ['Alexandra Park', -17.7833, 31.0667, 'harare', ['alex park', 'alexandra']],
  ['Mount Hampden', -17.7500, 31.0333, 'harare', ['mt hampden', 'new parliament']],
  ['Graniteside', -17.8500, 31.0500, 'harare', ['graniteside industrial']],
  ['Sunningdale', -17.7667, 30.9833, 'harare', ['sunningdale 1', 'sunningdale 2']],
  ['Mbare', -17.8667, 31.0333, 'harare', ['mbare musika', 'mbare market', 'ku mbare']],
  ['Hillside', -17.8500, 31.0667, 'harare', ['hillside shops']],
  ['Braeside', -17.8667, 31.0833, 'harare', ['braeside shops']],
  ['Queensdale', -17.8500, 30.9667, 'harare', ['queens dale']],
  ['Rugare', -17.8833, 30.9833, 'harare', ['rugare shops']],
  ['Hopley', -17.9333, 30.9833, 'harare', ['hopley 1', 'hopley 2', 'hopley farm']],
  ['St Mary\'s', -17.8833, 31.0000, 'harare', ['st marys', 'saint marys', 'st mary']],
  ['Killarney', -17.8167, 30.9833, 'harare', ['killarney shops']],
  ['Northwood', -17.7500, 30.9833, 'harare', ['northwood shops']],
  ['Ballantyne Park', -17.7667, 31.0667, 'harare', ['ballantyne']],
  ['Umwinsidale', -17.7667, 31.1000, 'harare', ['umwinsi']],
  ['Helensvale', -17.7500, 31.1000, 'harare', ['helensvale shops']],
  ['Glen Lorne', -17.7333, 31.0833, 'harare', ['glenlorne']],
  ['Hogerty Hill', -17.7333, 31.0500, 'harare', ['hogerty']],
  ['Chinamora', -17.7500, 30.9833, 'harare', ['chinamora shops']],
  ['Adylinn', -17.7833, 30.9833, 'harare', ['adylin']],
  ['Ashbrittle', -17.7833, 30.9667, 'harare', ['ashbrittle shops']],
  ['Hatcliffe', -17.7333, 31.0167, 'harare', ['hatcliffe extension']],
  ['Glen Norah', -17.8833, 31.0167, 'harare', ['glennorah', 'glen norah a', 'glen norah b']],
  ['Highfield', -17.8833, 30.9833, 'harare', ['highfield 1', 'highfield 2', 'high fields']],
  ['Lusaka', -17.9000, 30.9833, 'harare', ['lusaka high density']],
  ['Whitecliff', -17.8500, 30.9000, 'harare', ['white cliff']],
  ['Domboshava', -17.6000, 31.1333, 'harare', ['dombo']],
  ['Norton', -17.8833, 30.7000, 'harare', ['norton town']],
  ['Lake Chivero', -17.8833, 30.7833, 'harare', ['chivero', 'mcllwaine']],
  ['Cleveland Dam', -17.8500, 31.1500, 'harare', ['cleveland']],

  /* ---------------- Harare landmarks ---------------- */
  ['Sam Levy\'s Village', -17.7592, 31.0886, 'harare', ['sam levy', 'sam levys', 'samlevy', 'samlevys village', 'sam levy village']],
  ['Eastgate Mall', -17.8292, 31.0556, 'harare', ['eastgate', 'east gate', 'eastgate shopping centre']],
  ['Joina City', -17.8306, 31.0517, 'harare', ['joina', 'joina centre']],
  ['Avondale Shopping Centre', -17.7975, 31.0389, 'harare', ['avondale shops', 'avondale centre']],
  ['Westgate Mall', -17.8000, 30.9667, 'harare', ['westgate', 'westgate shopping mall']],
  ['Borrowdale Race Course', -17.7500, 31.0833, 'harare', ['race course', 'racecourse', 'borrowdale racecourse']],
  ['Robert Gabriel Mugabe Airport', -17.9319, 31.0928, 'harare', ['airport', 'rgm airport', 'harare airport', 'international airport', 'rgm']],
  ['National Sports Stadium', -17.8167, 30.9833, 'harare', ['stadium', 'national stadium', 'sports stadium']],
  ['Heroes Acre', -17.8167, 30.9167, 'harare', ['heroes acre', 'heroes']],
  ['Mbare Musika', -17.8667, 31.0333, 'harare', ['musika', 'mbare market', 'mbare bus terminus']],
  ['Parirenyatwa Hospital', -17.8167, 31.0500, 'harare', ['parirenyatwa', 'parirenyatwa hospital', 'pari']],
  ['Avenues Clinic', -17.8150, 31.0480, 'harare', ['avenues clinic', 'the avenues clinic']],
  ['University of Zimbabwe', -17.7833, 31.0500, 'harare', ['uz', 'university of zimbabwe', 'univ']],
  ['CABS Centre', -17.8300, 31.0500, 'harare', ['cabs', 'cabs centre']],
  ['Kamfinsa Shopping Centre', -17.8167, 31.0833, 'harare', ['kamfinsa', 'kamfinsa shops']],
  ['Copacabana', -17.8300, 31.0400, 'harare', ['copa', 'copacabana rank']],
  ['Harare Gardens', -17.8200, 31.0500, 'harare', ['gardens', 'harare garden']],
  ['Africa Unity Square', -17.8280, 31.0480, 'harare', ['unity square', 'africa unity']],
  ['Reserve Bank of Zimbabwe', -17.8280, 31.0500, 'harare', ['rbz', 'reserve bank']],
  ['State House', -17.7900, 31.0500, 'harare', ['state house', 'presidency']],
  ['Belgravia Shopping Centre', -17.8000, 31.0500, 'harare', ['belgravia shops']],
  ['Greendale Shopping Centre', -17.8167, 31.1333, 'harare', ['greendale shops']],
  ['Chisipite Shopping Centre', -17.7833, 31.1000, 'harare', ['chisipite shops']],
  ['Highlands Park Shopping Centre', -17.7900, 31.0900, 'harare', ['highlands shops']],
  ['Borrowdale Brooke Golf Club', -17.7400, 31.1000, 'harare', ['brooke golf', 'golf club']],
  ['Chitungwiza Town Centre', -18.0127, 31.0756, 'chitungwiza', ['chitungwiza', 'chitown', 'chitungwiza centre']],
  ['Makoni Shopping Centre', -18.0100, 31.0700, 'chitungwiza', ['makoni', 'makoni shops']],
  ['Epworth Overspill', -17.8931, 31.1472, 'harare', ['overspill', 'epworth']],
  ['Ruwa Town Centre', -17.8894, 31.2450, 'harare', ['ruwa', 'ruwa centre']],
  ['Zimpost Head Office', -17.8300, 31.0500, 'harare', ['zimpost', 'post office']],
  ['OK Zimbabwe Graniteside', -17.8500, 31.0500, 'harare', ['ok graniteside', 'ok zimbabwe']],
  ['Sakubva', -18.9333, 32.6500, 'mutare', ['sakubva musika']],

  /* ---------------- Bulawayo ---------------- */
  ['Bulawayo CBD', -20.1500, 28.5833, 'bulawayo', ['byo cbd', 'bulawayo centre', 'city hall', 'byo town']],
  ['Hillside', -20.1833, 28.6167, 'bulawayo', ['hillside shops', 'hillside byo']],
  ['Khumalo', -20.1667, 28.6000, 'bulawayo', ['khumalo shops', 'khumalo suburb']],
  ['Suburbs', -20.1667, 28.5833, 'bulawayo', ['the suburbs', 'suburbs byo']],
  ['Bellevue', -20.1833, 28.5667, 'bulawayo', ['bellevue shops']],
  ['Mzilikazi', -20.1500, 28.5667, 'bulawayo', ['mzilikazi 1', 'mzilikazi 2']],
  ['Nkulumane', -20.2000, 28.5333, 'bulawayo', ['nkulumane 1', 'nkulumane 2', 'nkulumane 5', 'nkulumane 8', 'nkulumane 12']],
  ['Pumula', -20.2167, 28.5000, 'bulawayo', ['pumula north', 'pumula south', 'pumula east']],
  ['Luveve', -20.1333, 28.5000, 'bulawayo', ['luveve 4', 'luveve 5']],
  ['Cowdray Park', -20.1000, 28.5000, 'bulawayo', ['cowdray', 'cowdray park 1']],
  ['Nketa', -20.1833, 28.5333, 'bulawayo', ['nketa 6', 'nketa 7', 'nketa 9']],
  ['Emakhandeni', -20.1500, 28.5333, 'bulawayo', ['makhandeni']],
  ['Tshabalala', -20.1833, 28.5167, 'bulawayo', ['tshabalala extension']],
  ['Barbourfields', -20.1500, 28.5667, 'bulawayo', ['bf', 'barbourfields stadium']],
  ['Ascot', -20.1667, 28.6000, 'bulawayo', ['ascot shops']],
  ['Mahatshula', -20.1333, 28.6333, 'bulawayo', ['mahatshula north', 'mahatshula east']],
  ['Killarney', -20.1167, 28.5667, 'bulawayo', ['killarney byo']],
  ['Burnside', -20.1333, 28.6167, 'bulawayo', ['burnside shops']],
  ['Matsheumhlope', -20.1667, 28.6333, 'bulawayo', ['matsheumhlope shops']],
  ['NUST', -20.1500, 28.6167, 'bulawayo', ['national university of science and technology', 'nust byo']],
  ['Joshua Mqabuko Nkomo Airport', -20.0167, 28.6167, 'bulawayo', ['bulawayo airport', 'jm nkomo airport', 'byo airport']],
  ['Egodini', -20.1500, 28.5833, 'bulawayo', ['egodini terminus', 'egodini rank']],
  ['Bulawayo Centre', -20.1500, 28.5833, 'bulawayo', ['byo centre mall']],

  /* ---------------- Other cities ---------------- */
  ['Mutare CBD', -18.9707, 32.6709, 'mutare', ['mutare town', 'mutare centre']],
  ['Mutare Main Market', -18.9750, 32.6700, 'mutare', ['mutare market']],
  ['Gweru CBD', -19.4500, 29.8167, 'gweru', ['gweru town', 'gweru centre']],
  /* Gweru suburbs: approximate centroids (about 300 m). A driver can also send an exact GPS pin. */
  ['Mkoba', -19.4900, 29.7800, 'gweru', ['mkoba township', 'mkoba 6', 'mkoba 7']],
  ['Senga', -19.4750, 29.8450, 'gweru', ['senga township']],
  ['Nehosho', -19.4850, 29.8300, 'gweru', ['nehosho township']],
  ['Ascot', -19.4400, 29.8000, 'gweru', ['ascot gweru']],
  ['Lundi Park', -19.4650, 29.8000, 'gweru', ['lundi']],
  ['Riverside', -19.4550, 29.8300, 'gweru', ['riverside gweru']],
  ['Southdowns', -19.4700, 29.8150, 'gweru', ['south downs']],
  ['Ivene', -19.4950, 29.8100, 'gweru', ['ivene township']],
  ['Windsor Park', -19.4350, 29.8200, 'gweru', ['windsor park gweru']],
  ['Mambo', -19.4650, 29.8450, 'gweru', ['mambo township']],
  ['Ridgemont', -19.4450, 29.8100, 'gweru', ['ridgemont gweru']],
  ['Athlone', -19.4400, 29.8250, 'gweru', ['athlone gweru']],
  ['Gweru Provincial Hospital', -19.4550, 29.8100, 'gweru', ['gweru hospital', 'provincial hospital gweru']],
  ['Kudzanai Bus Terminus', -19.4530, 29.8120, 'gweru', ['kudzanai', 'gweru bus terminus', 'gweru rank']],
  ['Masvingo CBD', -20.0667, 30.8333, 'masvingo', ['masvingo town', 'masvingo centre', 'fort victoria']],
  ['Great Zimbabwe', -20.2667, 30.9333, 'masvingo', ['great zimbabwe monument', 'ruins']],
  ['Victoria Falls Town', -17.9333, 25.8333, 'vicfalls', ['vic falls', 'victoria falls centre', 'vicfalls town']],
  ['Victoria Falls Airport', -18.0958, 25.8392, 'vicfalls', ['vic falls airport']],
  ['Chinhoyi CBD', -17.3667, 30.2000, 'chinhoyi', ['chinhoyi town', 'chinhoyi centre']],
  ['Chinhoyi Caves', -17.3500, 30.1333, 'chinhoyi', ['caves', 'chinhoyi caves']],
  ['Kwekwe CBD', -18.9333, 29.8167, 'kwekwe', ['kwekwe town', 'kwekwe centre']],
  ['Marondera CBD', -18.1833, 31.5500, 'marondera', ['marondera town', 'marondera centre']],
];

/* -------------------------------------------------------------- road names */
// Used for "corner X and Y" style pickups. Approximate midpoints.
const ROADS = {
  harare: [
    ['Samora Machel Avenue', -17.8250, 31.0450, ['samora machel', 'samora', 'samora machel ave']],
    ['Julius Nyerere Way', -17.8300, 31.0500, ['julius nyerere', 'nyerere', 'nyerere way']],
    ['Robert Mugabe Road', -17.8200, 31.0400, ['robert mugabe', 'mugabe road', 'mugabe']],
    ['Second Street', -17.8300, 31.0500, ['second street', '2nd street']],
    ['Sam Nujoma Street', -17.8100, 31.0450, ['sam nujoma', 'nujoma', 'nujoma street']],
    ['Liberation Legacy Way', -17.7900, 31.0700, ['borrowdale road', 'liberation legacy', 'borrowdale rd']],
    ['Harare Drive', -17.7800, 31.0200, ['harare drive']],
    ['Simon Mazorodze Road', -17.8600, 31.0300, ['simon mazorodze', 'mazorodze']],
    ['Kaguvi Street', -17.8250, 31.0480, ['kaguvi', 'kaguvi street']],
    ['Chiremba Road', -17.8100, 31.0800, ['chiremba', 'chiremba road']],
    ['Glenara Avenue', -17.7900, 31.0600, ['glenara', 'glenara ave']],
    ['Churchill Avenue', -17.8100, 31.0700, ['churchill', 'churchill ave']],
    ['Lomagundi Road', -17.8000, 30.9800, ['lomagundi', 'lomagundi road']],
    ['Alpes Road', -17.7900, 30.9900, ['alpes', 'alpes road']],
    ['Enterprise Road', -17.8200, 31.1200, ['enterprise', 'enterprise road']],
    ['Dieppe Road', -17.8000, 31.0600, ['dieppe']],
    ['Bishop Gaul Avenue', -17.8150, 31.0400, ['bishop gaul', 'gaul']],
    ['Fife Avenue', -17.8100, 31.0450, ['fife', 'fife ave']],
    ['Central Avenue', -17.8250, 31.0500, ['central ave', 'central avenue']],
    ['Mazowe Road', -17.7800, 31.0300, ['mazowe', 'mazowe road']],
    ['Baines Avenue', -17.8150, 31.0500, ['baines', 'simon muzenda', 'muzenda']],
    ['Livingstone Avenue', -17.8200, 31.0450, ['livingstone', 'livingstone ave']],
    ['Rekayi Tangwena', -17.8300, 31.0450, ['rekayi tangwena', 'tangwena']],
    ['Willowvale Road', -17.8600, 31.0100, ['willowvale road']],
    ['Seke Road', -17.8800, 31.1000, ['seke', 'seke road']],
    ['Mutare Road', -17.8500, 31.1500, ['mutare road']],
    ['Bulawayo Road', -17.8300, 30.9500, ['bulawayo road']],
  ],
  bulawayo: [
    ['Joshua Nkomo Street', -20.1500, 28.5800, ['joshua nkomo', 'nkomo street']],
    ['Robert Mugabe Way', -20.1500, 28.5850, ['mugabe way']],
    ['Leopold Takawira Avenue', -20.1500, 28.5900, ['takawira', 'leopold takawira']],
    ['Fife Street', -20.1500, 28.5833, ['fife street']],
    ['Main Street', -20.1500, 28.5833, ['main street']],
    ['12th Avenue', -20.1600, 28.5900, ['12th ave', 'twelfth avenue']],
    ['Khami Road', -20.1700, 28.5600, ['khami', 'khami road']],
    ['Matopos Road', -20.1900, 28.5500, ['matopos', 'matopos road']],
    ['Hillside Road', -20.1800, 28.6100, ['hillside road']],
  ],
};

/* ------------------------------------------------------------ lookup index */

/* Places are indexed per city. "CBD" exists in all ten cities, so a single
 * global name->place map would silently resolve every "CBD" to Harare. Keying
 * on `city|name` keeps them apart, and resolve() looks in the requested city
 * first, then falls back to the rest of the country. */
const INDEX = new Map(); // `${city}|${normalized key}` -> { key, place }
const PLACE_LIST = [];   // every place exactly once, aliases excluded

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function addKey(city, key, place) {
  if (!key) return;
  const id = city + '|' + key;
  if (!INDEX.has(id)) INDEX.set(id, { key, place });
}

for (const [name, lat, lng, city, aliases] of PLACES) {
  const place = { name, lat, lng, city, kind: 'place' };
  PLACE_LIST.push(place);
  addKey(city, norm(name), place);
  for (const a of aliases || []) addKey(city, norm(a), place);
}

const ROAD_INDEX = new Map();
for (const city of Object.keys(ROADS)) {
  for (const [name, lat, lng, aliases] of ROADS[city]) {
    const road = { name, lat, lng, city, kind: 'road' };
    PLACE_LIST.push(road);
    addKey(city, norm(name), road);
    for (const a of aliases || []) addKey(city, norm(a), road);
    ROAD_INDEX.set(norm(name), road);
    for (const a of aliases || []) ROAD_INDEX.set(norm(a), road);
  }
}

/* Every index entry, requested city first. Lets the matchers prefer a local
 * place over a same-named one 400 km away without writing two loops each. */
function entriesFor(city) {
  const same = [];
  const other = [];
  for (const e of INDEX.values()) (e.place.city === city ? same : other).push(e);
  return same.concat(other);
}

/* ------------------------------------------------------------------- maths */

function haversineKm(a, b) {
  if (!a || !b) return 0;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(h));
}

/** Road distance is longer than the straight line; 1.32 is a good city factor. */
function roadKm(a, b) {
  return haversineKm(a, b) * 1.32;
}

/** Average moving speed in Harare traffic, km/h, by hour of day. */
function avgSpeed(hour) {
  if (hour >= 6 && hour < 9) return 19;   // morning peak
  if (hour >= 16 && hour < 19) return 17; // evening peak
  if (hour >= 22 || hour < 5) return 34;  // empty roads
  return 26;
}

function etaMinutes(from, to, hour) {
  const km = roadKm(from, to);
  const h = hour == null ? new Date().getHours() : hour;
  return Math.max(2, Math.round((km / avgSpeed(h)) * 60) + 2);
}

/* -------------------------------------------------------------- fare engine */

const FARE = {
  base: 1.5,        // flag fall, USD
  perKm: 0.55,      // USD per road km
  perMin: 0.08,     // USD per minute of travel
  minimum: 2.0,     // no ride is cheaper than this
  longTripKm: 15,   // beyond this, per-km drops 10%
  longTripDiscount: 0.9,
};

function surgeFor(hour, flags) {
  const f = flags || {};
  if (f.rain) return 1.3;
  if (hour >= 22 || hour < 5) return 1.4;
  if ((hour >= 6 && hour < 9) || (hour >= 16 && hour < 19)) return 1.2;
  return 1.0;
}

/**
 * A transparent, explainable fare. Drivers and passengers can both see the
 * maths, which is the whole point of the inDrive model: no hidden algorithm.
 */
function quote(from, to, opts) {
  const o = opts || {};
  const hour = o.hour == null ? new Date().getHours() : o.hour;
  const km = roadKm(from, to);
  const mins = etaMinutes(from, to, hour);
  const surge = o.surge != null ? o.surge : surgeFor(hour, o.flags);

  let distanceCost = km * FARE.perKm;
  if (km > FARE.longTripKm) distanceCost *= FARE.longTripDiscount;

  const raw = (FARE.base + distanceCost + mins * FARE.perMin) * surge;
  const usd = Math.max(FARE.minimum, Math.round(raw * 2) / 2); // round to 50c
  const low = Math.max(FARE.minimum, Math.round((usd * 0.85) * 2) / 2);
  const high = Math.round((usd * 1.2) * 2) / 2;

  return {
    km: Math.round(km * 10) / 10,
    minutes: mins,
    surge,
    suggestedUsd: usd,
    rangeUsd: [low, high],
    breakdown: {
      base: FARE.base,
      distance: Math.round(distanceCost * 100) / 100,
      time: Math.round(mins * FARE.perMin * 100) / 100,
      surge,
    },
  };
}

function toZig(usd, rate) {
  const r = Number(rate) || 26.5;
  return Math.round(usd * r * 100) / 100;
}

/* ------------------------------------------------------------- resolution */

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/**
 * Resolve a free-text place to coordinates.
 * Returns { ok, place, candidates, reason }.
 *   ok=true  -> confident match
 *   ok=false -> either no match or ambiguous (candidates listed)
 */
function resolve(text, opts) {
  const o = opts || {};
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, reason: 'empty', candidates: [] };

  // 1. Raw coordinates: "-17.8292, 31.0522" or "17.8292S 31.0522E"
  const coord = parseCoords(raw);
  if (coord) {
    return {
      ok: true, confidence: 1, how: 'coordinates',
      place: { name: 'Shared location', lat: coord.lat, lng: coord.lng, city: o.city || 'harare', kind: 'pin' },
    };
  }

  const q = norm(raw);
  const city = o.city || 'harare';

  // 2. Exact gazetteer hit, in the requested city first
  const local = INDEX.get(city + '|' + q);
  if (local) {
    return { ok: true, confidence: 1, how: 'exact', place: local.place };
  }
  for (const e of INDEX.values()) {
    if (e.key === q) return { ok: true, confidence: 0.95, how: 'exact', place: e.place };
  }

  // 3. "corner X and Y" / "X & Y" intersection
  const inter = parseIntersection(raw, city);
  if (inter) return inter;

  const pool = entriesFor(city);

  // 4. Longest substring hit: "the shops at Sam Levy's Village" -> Sam Levy's
  let best = null;
  for (const { key, place } of pool) {
    if (key.length < 4) continue;
    if (q.includes(key) && (!best || key.length > best.key.length)) best = { key, place };
  }
  if (best && best.key.length >= 5) {
    return { ok: true, confidence: 0.92, how: 'contained', place: best.place };
  }

  // 5. Fuzzy: typos like "avondal", "borrowdal", "eastgat"
  const words = q.split(' ').filter((w) => w.length >= 4);
  let fuzzy = null;
  for (const { key, place } of pool) {
    if (key.length < 5) continue;
    for (const w of words) {
      const d = levenshtein(w, key);
      const tol = key.length <= 6 ? 1 : key.length <= 10 ? 2 : 3;
      if (d <= tol) {
        const score = 1 - d / Math.max(w.length, key.length);
        if (!fuzzy || score > fuzzy.score) fuzzy = { place, score, key };
      }
    }
  }
  if (fuzzy && fuzzy.score >= 0.72) {
    return { ok: true, confidence: Math.round(fuzzy.score * 100) / 100, how: 'fuzzy', place: fuzzy.place };
  }

  // 6. Ambiguous: several candidates share a word ("Glen View 3" vs "Glen Norah")
  const cands = [];
  for (const { key, place } of pool) {
    for (const w of words) {
      if (w.length >= 4 && key.includes(w)) { cands.push(place); break; }
    }
  }
  const uniq = dedupe(cands);
  if (uniq.length > 1) {
    return { ok: false, reason: 'ambiguous', candidates: uniq.slice(0, 5) };
  }
  if (uniq.length === 1) {
    return { ok: true, confidence: 0.6, how: 'partial', place: uniq[0] };
  }

  return { ok: false, reason: 'not_found', candidates: [] };
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (seen.has(p.name)) continue;
    seen.add(p.name);
    out.push(p);
  }
  return out;
}

function parseCoords(text) {
  const t = String(text).trim();
  let m = /^(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)$/.exec(t);
  if (m) {
    const lat = parseFloat(m[1]);
    const lng = parseFloat(m[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng };
  }
  m = /^(-?\d{1,2}(?:\.\d+)?)\s*([NS])\s*[, ]?\s*(-?\d{1,3}(?:\.\d+)?)\s*([EW])$/i.exec(t);
  if (m) {
    let lat = parseFloat(m[1]);
    let lng = parseFloat(m[3]);
    if (/s/i.test(m[2])) lat = -Math.abs(lat);
    if (/w/i.test(m[4])) lng = -Math.abs(lng);
    return { lat, lng };
  }
  return null;
}

function parseIntersection(text, city) {
  const t = norm(text);
  const m = /(?:corner|cnr|cor|kona)\s+(?:of\s+)?(.+?)\s+(?:and|&|na|ne|with)\s+(.+)$/.exec(t);
  if (!m) return null;
  const a = findRoad(m[1], city);
  const b = findRoad(m[2], city);
  if (!a || !b) return null;
  if (a.city !== b.city) return null;
  return {
    ok: true, confidence: 0.85, how: 'intersection',
    place: {
      name: `Corner ${a.name} & ${b.name}`,
      lat: (a.lat + b.lat) / 2,
      lng: (a.lng + b.lng) / 2,
      city: a.city,
      kind: 'intersection',
    },
  };
}

function findRoad(text, city) {
  const q = norm(text);
  let best = null;
  let fallback = null;
  for (const [key, road] of ROAD_INDEX) {
    if (key.length < 4) continue;
    if (!q.includes(key)) continue;
    if (!fallback || key.length > fallback.key.length) fallback = { key, road };
    if (city && road.city !== city) continue;
    if (!best || key.length > best.key.length) best = { key, road };
  }
  const hit = best || fallback;
  return hit ? hit.road : null;
}

/** Everything within `km` of a point — used by the dispatch board. */
function nearby(point, km, city) {
  const out = [];
  for (const place of PLACE_LIST) {
    if (city && place.city !== city) continue;
    const d = haversineKm(point, place);
    if (d <= km) out.push({ ...place, distanceKm: Math.round(d * 10) / 10 });
  }
  return out.sort((a, b) => a.distanceKm - b.distanceKm);
}

/** Data the map needs: every place in one city, plus its roads. */
function mapData(city) {
  const c = city || 'harare';
  const places = [];
  const seen = new Set();
  for (const place of PLACE_LIST) {
    if (place.city !== c || seen.has(place.name)) continue;
    seen.add(place.name);
    places.push({ name: place.name, lat: place.lat, lng: place.lng, kind: place.kind });
  }
  return {
    city: c,
    centre: CITIES[c] || CITIES.harare,
    bbox: (CITIES[c] || CITIES.harare).bbox,
    places,
    roads: (ROADS[c] || []).map(([name, lat, lng]) => ({ name, lat, lng })),
    cities: Object.keys(CITIES).map((k) => ({ key: k, ...CITIES[k] })),
  };
}

module.exports = {
  CITIES, PLACES, ROADS, FARE,
  haversineKm, roadKm, avgSpeed, etaMinutes,
  quote, surgeFor, toZig,
  resolve, parseCoords, parseIntersection, nearby, mapData,
  norm, levenshtein,
  allPlaces: () => PLACE_LIST.slice(),
};
