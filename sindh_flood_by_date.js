/*******************************************************************************
 * SINDH FLOOD MAP, AUGUST 2022 (Node.js, Google Earth Engine)
 *
 * Finds flood water with Sentinel-1 radar:
 *   1. Each satellite pass is checked alone, then the dates are joined.
 *      A place is flooded if it was flooded on ANY date.
 *   2. Each pass is compared with May images from the SAME satellite track.
 *   3. Places that also look like water in the same weeks of a normal year
 *      are shown as "normal summer water", not as flood.
 *
 * Run (see README.md for the setup):
 *   node sindh_flood_by_date.js YOUR-PROJECT-ID            (results + web map)
 *   node sindh_flood_by_date.js YOUR-PROJECT-ID --export   (also export to Drive)
 *   node sindh_flood_by_date.js YOUR-PROJECT-ID --loose    (easier flood rules)
 ******************************************************************************/

const fs = require('fs');
const { spawnSync } = require('child_process');
const ee = require('@google/earthengine');


// ============================================================================
// 1. SETTINGS (change values only here)
// ============================================================================

const PROJECT_ID = process.argv.slice(2).find((a) => !a.startsWith('--'));
const DO_EXPORT = process.argv.includes('--export');

// --loose uses easier flood rules. It finds more flood under crops, but it can
// also add false flood. Its files get "_loose" in the name.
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
const MAX_FLOOD_VV = LOOSE ? -12 : -16;  // VV must be below this (dB)
const WATER_MONTHS = 10;     // water for this many months or more = permanent
const MAX_SLOPE = 5;         // degrees; steeper land is removed
const MIN_PATCH = 8;         // pixels; smaller patches are removed (map only)
const SPECKLE_RADIUS = 30;   // metres

const STATS_SCALE = 100;     // metres, for the statistics
const EXPORT_SCALE = 10;     // metres, for the GeoTIFF (20 or 30 if too slow)
const TILE_SCALE = 4;        // use 8 or 16 if you see a memory error
const UTM = 'EPSG:32642';    // UTM zone 42N

const FLOOD_COL = 'e31a1c';   // red
const NORMAL_COL = '41b6e6';  // light blue
const WATER_COL = '08519c';   // dark blue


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

const tiles = (image, style) => new Promise((resolve, reject) =>
  image.getMapId(style, (map, error) =>
    error ? reject(new Error(error)) : resolve(map.urlFormat)));

const startTask = (task) => new Promise((resolve, reject) =>
  task.start(() => resolve(task.id), (e) => reject(new Error(e))));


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
    throw new Error('Add your project ID: node sindh_flood_by_date.js YOUR-PROJECT-ID');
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

  // WorldPop, Pakistan, 2020. Each pixel = number of people.
  const popCol = ee.ImageCollection('WorldPop/GP/100m/pop')
    .filter(ee.Filter.inList('country', ['PAK', 'Pakistan']))
    .filter(ee.Filter.eq('year', 2020));

  // --- Ask Earth Engine which images exist ---
  const info = await get(ee.Dictionary({
    before_orbits: beforeAll.aggregate_array(ORBIT_PROP),
    flood_orbits: floodAll.aggregate_array(ORBIT_PROP),
    flood_times: floodAll.aggregate_array('system:time_start'),
    normal_orbits: normalAll.aggregate_array(ORBIT_PROP),
    normal_times: normalAll.aggregate_array('system:time_start'),
    worldpop_images: popCol.size(),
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
  if (info.worldpop_images !== 1) {
    throw new Error('Expected 1 WorldPop image. Check the country and year filter.');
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

  // --- Statistics ---
  const cropland = ee.ImageCollection('ESA/WorldCover/v200')
    .first().select('Map').eq(40);
  const km2 = ee.Image.pixelArea().divide(1e6);
  const area = (mask, name) => km2.updateMask(mask).rename(name);
  const sumAreas = (bands) => ee.Image.cat(bands).reduceRegion({
    reducer: ee.Reducer.sum(),
    geometry: aoi,
    crs: UTM,
    scale: STATS_SCALE,
    bestEffort: true,
    maxPixels: 1e9,
    tileScale: TILE_SCALE,
  });

  const totals = sumAreas([
    area(anyDate.mask(), 'observed_km2'),
    area(anyDate.mask().and(normalYear.mask()), 'observed_both_years_km2'),
    area(allWater, 'all_water_2022_km2'),
    area(summer, 'normal_summer_water_km2'),
    area(flood, 'flood_km2'),
    area(flood.and(cropland), 'flood_cropland_km2'),
  ]);

  // Sum people on WorldPop's own grid, so nobody is counted twice.
  const population = ee.Image(popCol.first()).select('population');
  const people = population.updateMask(flood).rename('people').reduceRegion({
    reducer: ee.Reducer.sum(),
    geometry: aoi,
    crs: population.projection(),
    bestEffort: true,
    maxPixels: 1e9,
    tileScale: TILE_SCALE,
  });

  // Flood on each date alone.
  passes.forEach((p) => {
    p.key = 'd' + p.date.replace(/-/g, '') + '_t' + p.orbit;
    p.flood = p.water.and(land).and(normalWater.not());
  });
  const byDate = sumAreas([].concat(...passes.map((p) => [
    area(p.water.mask(), p.key + '_seen_km2'),
    area(p.flood, p.key + '_flood_km2'),
  ])));

  // --- Web map ---
  const vv = { bands: ['VV'], min: -25, max: 0 };
  const layers = [];
  const addLayer = async (name, image, style, on) =>
    layers.push([name, await tiles(image.clip(aoi), style), on]);
  await addLayer('Before flood (VV, May 2022)', smooth(
    beforeAll.filter(ee.Filter.inList(ORBIT_PROP, usedOrbits)).median()), vv, false);
  await addLayer('During flood (VV, all dates)', smooth(
    floodAll.filter(ee.Filter.inList(ORBIT_PROP, usedOrbits)).median()), vv, true);
  await addLayer('Permanent water', permanentWater.selfMask(), { palette: [WATER_COL] }, true);
  await addLayer('Normal summer water', summerMap, { palette: [NORMAL_COL] }, true);
  await addLayer('Flood extent, all dates', floodMap, { palette: [FLOOD_COL] }, true);
  for (const p of passes) {
    await addLayer('Flood on ' + label(p), dropSmall(p.flood), { palette: [FLOOD_COL] }, false);
  }
  fs.writeFileSync('flood_map_by_date' + TAG + '.html', webPage(layers));
  console.log('\nMap saved: flood_map_by_date' + TAG + '.html (open it today; the links expire)');

  // --- Exports. 0 = not flood, 1 = flood, 2 = normal summer water, 255 = no data ---
  if (DO_EXPORT) {
    const classes = summerMap.multiply(2).unmask(0, false)
      .add(floodMap.unmask(0, false))
      .updateMask(anyDate.mask())
      .unmask(255, false)
      .toByte().rename('class');
    await startTask(ee.batch.Export.image.toDrive({
      image: classes,
      description: 'sindh_flood_2022_by_date_map' + TAG,
      fileNamePrefix: 'sindh_flood_2022_by_date_map' + TAG,
      region: aoi,
      scale: EXPORT_SCALE,
      crs: UTM,
      maxPixels: 1e10,
      fileFormat: 'GeoTIFF',
    }));
    await startTask(ee.batch.Export.table.toDrive({
      collection: ee.FeatureCollection([
        ee.Feature(null, totals.combine(people).combine(byDate))]),
      description: 'sindh_flood_2022_by_date_stats' + TAG,
      fileNamePrefix: 'sindh_flood_2022_by_date_stats' + TAG,
      fileFormat: 'CSV',
    }));
    console.log('Exports started. Watch them: https://code.earthengine.google.com/tasks');
  }

  // --- Results with units. Three smaller requests are safer than one big one ---
  const ask = async (what, dictionary) => {
    console.log('Calculating ' + what + ' ...');
    try {
      return await get(dictionary);
    } catch (e) {
      console.log('  FAILED: ' + e.message +
        '\n  Set TILE_SCALE to 8 or 16, or use --export and read the CSV in Drive.');
      return null;
    }
  };
  const show = (v) => (v === null || v === undefined) ? 'no data' : v.toFixed(0);

  console.log('\n--- RESULTS (this can take several minutes) ---');
  const t = await ask('areas', totals);
  if (t) {
    console.log('Area with radar data in 2022: ' + show(t.observed_km2) + ' km2');
    console.log('  of this, also seen in the normal year: ' + show(t.observed_both_years_km2) + ' km2');
    console.log('All water found in 2022: ' + show(t.all_water_2022_km2) + ' km2');
    console.log('  Normal summer water: ' + show(t.normal_summer_water_km2) + ' km2');
    console.log('  FLOOD: ' + show(t.flood_km2) + ' km2');
    console.log('  Flooded cropland: ' + show(t.flood_cropland_km2) + ' km2');
  }
  const n = await ask('people', people);
  if (n) {
    console.log('People living in flooded pixels: ' + show(n.people) + ' people (2020 population)');
  }
  const d = await ask('each date', byDate);
  if (d) {
    console.log('Flood on each date (each track sees a different part of the area):');
    for (const p of passes) {
      console.log('  ' + label(p) + ': ' + show(d[p.key + '_flood_km2']) +
        ' km2 flooded, out of ' + show(d[p.key + '_seen_km2']) + ' km2 seen');
    }
  }
  const strip = (p) => ({ date: p.date, track: p.orbit });
  fs.writeFileSync('results_by_date' + TAG + '.json', JSON.stringify({
    flood_dates: passes.map(strip),
    normal_year_dates: normalPasses.map(strip),
    totals: t, people: n, by_date: d,
  }, null, 2));
  console.log('\nSaved: results_by_date' + TAG + '.json');
}


// ============================================================================
// 4. WEB PAGE WITH THE MAP AND LEGEND (uses the free Leaflet map library)
// ============================================================================

function webPage(layers) {
  const [w, s, e, n] = BOX;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Sindh flood 2022</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css">
<script src="https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js"></script>
<style>html,body,#map{height:100%;margin:0}
.legend{background:#fff;color:#222;padding:8px 12px;font:13px sans-serif;line-height:20px}
.legend i{display:inline-block;width:14px;height:14px;margin-right:8px;vertical-align:-2px}</style>
</head><body><div id="map"></div><script>
const map = L.map('map').fitBounds([[${s},${w}],[${n},${e}]]);
const esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
L.tileLayer(esri + 'World_Imagery/MapServer/tile/{z}/{y}/{x}',
  {attribution: 'Background: Esri World Imagery and contributors'}).addTo(map);
const places = L.tileLayer(
  esri + 'Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
  {zIndex: 10}).addTo(map);
const control = L.control.layers(null, {'Place names': places}, {collapsed: false}).addTo(map);
${JSON.stringify(layers)}.forEach(([name, url, on], i) => {
  const layer = L.tileLayer(url, {zIndex: i + 2, attribution: 'Google Earth Engine, Copernicus Sentinel-1'});
  control.addOverlay(layer, name);
  if (on) layer.addTo(map);
});
L.rectangle([[${s},${w}],[${n},${e}]], {color: '#ffd400', weight: 2, fill: false}).addTo(map);
const legend = L.control({position: 'bottomleft'});
legend.onAdd = () => {
  const div = L.DomUtil.create('div', 'legend');
  div.innerHTML = '<b>Sindh flood, Aug-Sep 2022</b><br>' +
    '<i style="background:#${FLOOD_COL}"></i>Flood extent<br>' +
    '<i style="background:#${NORMAL_COL}"></i>Normal summer water (also wet in ${NORMAL_START.slice(0, 4)})<br>' +
    '<i style="background:#${WATER_COL}"></i>Permanent water (${WATER_MONTHS}+ months)<br>' +
    '<i style="background:#222"></i>Radar: low VV (smooth or water)<br>' +
    '<i style="background:#ddd"></i>Radar: high VV (rough or urban)<br>' +
    '<i style="background:#ffd400"></i>Study area outline';
  return div;
};
legend.addTo(map);
</script></body></html>
`;
}


main().then(() => process.exit(0)).catch((e) => {
  console.error('\nERROR: ' + e.message);
  process.exit(1);
});
