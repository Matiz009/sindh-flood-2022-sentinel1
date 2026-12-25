/*******************************************************************************
 * SINDH FLOOD MAP, AUGUST 2022 - get data for the Copernicus EMS check
 *
 * This downloads YOUR flood map for the three EMSR629 areas (Larkana,
 * Shikarpur, Jacobabad) at 10 m, so it can be compared with the EMS polygons.
 * It uses the same rules as sindh_flood_by_date.js. No Google Drive needed.
 *
 * Run:
 *   node sindh_flood_check.js YOUR-PROJECT-ID
 *   node sindh_flood_check.js YOUR-PROJECT-ID --loose    (easier flood rules)
 * Result: three zip files, one for each area.
 ******************************************************************************/

const fs = require('fs');
const { spawnSync } = require('child_process');
const ee = require('@google/earthengine');


// ============================================================================
// 1. SETTINGS (change values only here)
// ============================================================================

const PROJECT_ID = process.argv.slice(2).find((a) => !a.startsWith('--'));

// --loose uses the same easier rules as sindh_flood_by_date.js --loose.
const LOOSE = process.argv.includes('--loose');
const TAG = LOOSE ? '_loose' : '';

// Dates. The END date is NOT included by Earth Engine, so it is one day later.
const BEFORE_START = '2022-05-01';
const BEFORE_END = '2022-06-01';    // last day used: 31 May 2022
const FLOOD_START = '2022-08-25';
const FLOOD_END = '2022-09-07';     // last day used: 6 September 2022

// The same weeks in a year without a big flood.
const NORMAL_START = '2021-08-25';
const NORMAL_END = '2021-09-07';    // last day used: 6 September 2021

const BOX = [67.0, 25.5, 69.5, 28.5];  // west, south, east, north
const ORBIT = 'DESCENDING';            // or 'ASCENDING'; use one only

const MIN_FALL_DB = LOOSE ? 1 : 3;       // VV must fall by at least this much (dB)
const MAX_FLOOD_VV = LOOSE ? -12 : -16;    // VV must be below this (dB)
const WATER_MONTHS = 10;     // water for this many months or more = permanent
const MAX_SLOPE = 5;         // degrees; steeper land is removed
const MIN_PATCH = 8;         // pixels; smaller patches are removed (map only)
const SPECKLE_RADIUS = 30;   // metres

const CHECK_DATE = '2022-08-30';  // date of the EMS satellite images
const SCALE = 10;                 // metres
const PARTS = 2;                  // each area is downloaded in 2 x 2 parts

// The three EMS areas in UTM metres: west, south, east, north.
const AREAS = {
  Larkana: [408570, 3037280, 444700, 3063950],
  Shikarpur: [449050, 3069820, 485180, 3096490],
  Jacobabad: [425480, 3108800, 461610, 3135470],
};
const UTM = 'EPSG:32642';    // UTM zone 42N


// ============================================================================
// 2. SIGN IN
// ============================================================================

// Ask the Python library for a one-hour access token, using the login that
// "earthengine authenticate" saved. No password or key is kept in this file.
function getToken() {
  const code = [
    'import ee.oauth, google.oauth2.credentials as c',
    'import google.auth.transport.requests as r',
    'k = c.Credentials(None, **ee.oauth.get_credentials_arguments())',
    'k.refresh(r.Request())',
    'print(k.token)',
  ].join('\n');
  let problem = 'Python was not found.';
  for (const python of ['python3', 'python', 'py']) {
    const run = spawnSync(python, ['-c', code], { encoding: 'utf8' });
    if (run.status === 0 && run.stdout.trim()) return run.stdout.trim();
    if (run.stderr && run.stderr.trim()) {
      problem = run.stderr.trim().split('\n').pop();
    }
  }
  throw new Error('Sign-in failed: ' + problem +
    '\nRun: python -c "import ee; ee.Authenticate(auth_mode=\'localhost\')"');
}

function start() {
  return new Promise((resolve, reject) => {
    ee.data.setAuthToken('', 'Bearer', getToken(), 3600, [], () => {
      ee.initialize(null, null, resolve,
        (e) => reject(new Error('Earth Engine did not start: ' + e)),
        null, PROJECT_ID);
    }, false);
  });
}

// Small helpers: wait for an answer from Earth Engine.
const get = (obj) => new Promise((resolve, reject) =>
  obj.evaluate((value, error) =>
    error ? reject(new Error(error)) : resolve(value)));

const link = (image, params) => new Promise((resolve, reject) =>
  image.getDownloadURL(params, (url, error) =>
    url ? resolve(url) : reject(new Error(error))));

// Download one part. Try three times, because big requests can fail once.
async function download(image, box, file) {
  let problem;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const url = await link(image, {
        region: ee.Geometry.Rectangle(box, UTM, false),
        crs: UTM,
        scale: SCALE,
        filePerBand: false,
        format: 'GEO_TIFF',
      });
      const answer = await fetch(url);
      if (!answer.ok) throw new Error((await answer.text()).slice(0, 300));
      fs.writeFileSync(file, Buffer.from(await answer.arrayBuffer()));
      return;
    } catch (e) {
      problem = e;
      console.log('    attempt ' + attempt + ' failed: ' + e.message);
    }
  }
  throw problem;
}



// ============================================================================
// 3. ANALYSIS
// ============================================================================

const ORBIT_PROP = 'relativeOrbitNumber_start';

// Turn the image list into satellite passes: one track on one day.
// This runs on your computer, not on Earth Engine.
function listPasses(orbits, times, usedOrbits) {
  const seen = new Map();
  orbits.forEach((orbit, i) => {
    if (!usedOrbits.includes(orbit)) return;
    const date = new Date(times[i]).toISOString().slice(0, 10);
    seen.set(date + '_' + orbit, { date, orbit });
  });
  return [...seen.values()].sort((a, b) =>
    a.date.localeCompare(b.date) || a.orbit - b.orbit);
}

async function main() {
  if (!PROJECT_ID) {
    throw new Error('Add your project ID: node sindh_flood_check.js YOUR-PROJECT-ID');
  }
  await start();
  console.log('Signed in. Project: ' + PROJECT_ID);
  console.log('Flood rule: VV fell by ' + MIN_FALL_DB + ' dB or more, and is below ' + MAX_FLOOD_VV + ' dB');

  const aoi = ee.Geometry.Rectangle(BOX);

  // --- Load Sentinel-1 (values are already in dB) ---
  const s1 = ee.ImageCollection('COPERNICUS/S1_GRD')
    .filterBounds(aoi)
    .filter(ee.Filter.eq('instrumentMode', 'IW'))
    .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VV'))
    .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VH'))
    .filter(ee.Filter.eq('resolution_meters', 10))
    .filter(ee.Filter.eq('orbitProperties_pass', ORBIT))
    .select(['VV', 'VH']);
  const beforeAll = s1.filterDate(BEFORE_START, BEFORE_END);
  const floodAll = s1.filterDate(FLOOD_START, FLOOD_END);
  const normalAll = s1.filterDate(NORMAL_START, NORMAL_END);

  // --- Ask Earth Engine which images exist ---
  const info = await get(ee.Dictionary({
    before_orbits: beforeAll.aggregate_array(ORBIT_PROP),
    flood_orbits: floodAll.aggregate_array(ORBIT_PROP),
    flood_times: floodAll.aggregate_array('system:time_start'),
    normal_orbits: normalAll.aggregate_array(ORBIT_PROP),
    normal_times: normalAll.aggregate_array('system:time_start'),
  }));

  // Keep only the tracks that are in both 2022 periods.
  const usedOrbits = [...new Set(info.before_orbits)]
    .filter((o) => info.flood_orbits.includes(o)).sort((a, b) => a - b);
  const passes = listPasses(info.flood_orbits, info.flood_times, usedOrbits);
  const normalPasses = listPasses(info.normal_orbits, info.normal_times, usedOrbits);
  const normalOrbits = [...new Set(normalPasses.map((p) => p.orbit))];

  const label = (p) => p.date + ' (track ' + p.orbit + ')';
  console.log('\n--- IMAGE CHECK (direction used: ' + ORBIT + ') ---');
  console.log('Tracks used: ' + usedOrbits.join(', '));
  for (const o of usedOrbits) {
    console.log('  Track ' + o + ': ' +
      info.before_orbits.filter((x) => x === o).length + ' images in May 2022');
  }
  console.log('Flood dates:       ' + passes.map(label).join(', '));
  console.log('Normal-year dates: ' + (normalPasses.map(label).join(', ') || 'none'));
  for (const o of usedOrbits) {
    if (!normalOrbits.includes(o)) {
      console.log('WARNING: track ' + o + ' has no normal-year image. There, normal ' +
        'summer water may be counted as flood.');
    }
  }
  if (passes.length === 0) {
    throw new Error('No common track. Change ORBIT to the other direction.');
  }
  // --- Prepare the images ---
  // Small moving median to reduce speckle. Only VV is used in the rule.
  const smooth = (image) => image.select('VV')
    .focalMedian(SPECKLE_RADIUS, 'circle', 'meters').rename('VV');
  const onTrack = (col, orbit) => col.filter(ee.Filter.eq(ORBIT_PROP, orbit));

  // One May 2022 median for each track.
  const beforeByTrack = {};
  usedOrbits.forEach((o) => {
    beforeByTrack[o] = smooth(onTrack(beforeAll, o).median());
  });

  // The water rule: VV fell enough since May AND is now dark enough.
  // 1 = yes, 0 = no, empty = no radar data.
  const looksFlooded = (image, orbit) =>
    beforeByTrack[orbit].subtract(image).gte(MIN_FALL_DB)
      .and(image.lt(MAX_FLOOD_VV)).rename('water');

  // --- Step A: check each flood date alone ---
  passes.forEach((p) => {
    const nextDay = ee.Date(p.date).advance(1, 'day');
    p.image = smooth(onTrack(floodAll, p.orbit)
      .filterDate(p.date, nextDay).median());
    p.water = looksFlooded(p.image, p.orbit);
  });

  // --- Step B: join the dates. max() gives 1 if ANY date is 1 ---
  const anyDate = ee.ImageCollection(passes.map((p) => p.water)).max();

  // --- Step C: the same rule for the same weeks of the normal year ---
  // A median for each track shows the usual state, not one unusual day.
  const normalParts = normalOrbits.map((o) =>
    looksFlooded(smooth(onTrack(normalAll, o).median()), o));
  const normalYear = normalParts.length ?
    ee.ImageCollection(normalParts).max() :
    ee.Image(0).rename('water').updateMask(0);
  const normalWater = normalYear.unmask(0, false);  // no data = not "normal"

  // --- Step D: remove permanent water and steep land ---
  const permanentWater = ee.Image('JRC/GSW1_4/GlobalSurfaceWater')
    .select('seasonality').unmask(0).gte(WATER_MONTHS);
  const slope = ee.Terrain.slope(
    ee.Image('USGS/SRTMGL1_003').select('elevation'));
  const land = permanentWater.not().and(slope.lte(MAX_SLOPE));

  const allWater = anyDate.and(land);                   // everything wet in 2022
  const flood = allWater.and(normalWater.not());        // wet in 2022 only
  const summer = allWater.and(normalWater);             // also wet in the normal year

  // Remove small patches. For the map and GeoTIFF only, not the statistics:
  // at 100 m, 8 pixels would be 80,000 m2 and real floods would be lost.
  const dropSmall = (image) => image.selfMask().updateMask(
    image.selfMask().connectedPixelCount(MIN_PATCH, true).gte(MIN_PATCH));
  const floodMap = dropSmall(flood);
  const summerMap = dropSmall(summer);

  // --- Put three layers in one small image ---
  const pass = passes.find((p) => p.date === CHECK_DATE);
  if (!pass) throw new Error('No radar image on ' + CHECK_DATE + '.');

  // Layer 1: 0 = not flood, 1 = flood, 2 = normal summer water,
  //          3 = permanent water, 255 = no radar data.
  const classes = summerMap.multiply(2).unmask(0, false)
    .add(floodMap.unmask(0, false))
    .where(permanentWater, 3)
    .updateMask(anyDate.mask())
    .unmask(255, false)
    .toByte().rename('class');

  // Layers 2 and 3: VV in steps of 0.2 dB, stored as small whole numbers.
  // VV in dB = value / 5 - 40. The value 0 means no radar data.
  const pack = (image, name) => image.add(40).multiply(5).round()
    .clamp(1, 255).unmask(0, false).toByte().rename(name);
  const output = ee.Image.cat([
    classes,
    pack(beforeByTrack[pass.orbit], 'before'),
    pack(pass.image, 'during'),
  ]);

  // --- Download ---
  console.log('\nDownloading. This can take several minutes.');
  for (const [name, [w, s, e, n]] of Object.entries(AREAS)) {
    const folder = 'check_' + name + TAG;
    fs.mkdirSync(folder, { recursive: true });
    const stepX = Math.ceil((e - w) / SCALE / PARTS) * SCALE;
    const stepY = Math.ceil((n - s) / SCALE / PARTS) * SCALE;
    for (let i = 0; i < PARTS; i++) {
      for (let j = 0; j < PARTS; j++) {
        const box = [w + i * stepX, s + j * stepY,
          Math.min(e, w + (i + 1) * stepX), Math.min(n, s + (j + 1) * stepY)];
        console.log('  ' + name + ': part ' + (i * PARTS + j + 1) + ' of ' + PARTS * PARTS);
        await download(output, box, folder + '/part_' + i + j + '.tif');
      }
    }
    // Windows 10 and 11 have "tar", which can also make zip files.
    const zip = spawnSync('tar', ['-a', '-c', '-f', folder + '.zip', folder]);
    console.log(zip.status === 0 ? '  Saved: ' + folder + '.zip' :
      '  Saved folder ' + folder + '. Right-click it and compress it to a zip file.');
  }
  console.log('\nDone. Attach the three check_ zip files in the chat.');
}


main().then(() => process.exit(0)).catch((e) => {
  console.error('\nERROR: ' + e.message);
  process.exit(1);
});
