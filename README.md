# Sindh flood map, August 2022

A map of the August 2022 flood in Sindh, Pakistan, made with Sentinel-1 radar and Google Earth Engine, and checked against Copernicus EMS.

**Website:** https://sindh-flood-2022-sentinel1.vercel.app

**Main result:** about **12,703 km² of flooding** in the study area between 25 August and 6 September 2022. Compared with Copernicus in three areas, the map has **95% precision but only 59% recall**. Where it shows flood, it is usually right, but it misses a large part of the flood. The total is probably too low.

<img src="images/flood_map.png" width="520" alt="Map of the study area. A large connected flood area runs along the western hills down to Manchar Lake, with more flooding in the north and along the Indus.">

*Flood map, 25 August to 6 September 2022 (strict rule). Red: flood. Light blue: normal summer water. Dark blue: permanent water. Grey: radar image.*

## Results

| | Strict rule (main result) | Less strict rule |
|---|---|---|
| Flooded area | 12,703 km² | 16,298 km² |
| Flooded cropland | 9,453 km² | 11,769 km² |
| People living in flooded pixels (2020 population) | 3.83 million | 5.47 million |
| Normal summer water, not counted as flood | 599 km² | 4,245 km² |

The study area is a rectangle (67.0 to 69.5°E, 25.5 to 28.5°N, 82,621 km²). It is not the same as Sindh province.

The map mostly shows one day: the satellite pass on 30 August saw 90% of the area and holds 94% of the strict flood.

## Check against Copernicus EMS

The check uses the [EMSR629](https://mapping.emergency.copernicus.eu/activations/EMSR629) flood polygons, made from SPOT 6/7 images of 30 August 2022.

| Area | Rule | Precision | Recall | IoU | IoU if everything is marked flood |
|---|---|---|---|---|---|
| Larkana | Strict | 98% | 66% | 0.65 | 0.59 |
| Shikarpur | Strict | 99% | 47% | 0.47 | 0.70 |
| Jacobabad | Strict | 88% | 67% | 0.61 | 0.55 |
| **All three** | **Strict** | **95%** | **59%** | **0.57** | **0.61** |
| All three | Less strict | 88% | 69% | 0.63 | 0.61 |

![The flood map compared with Copernicus EMS in Larkana, Shikarpur and Jacobabad](images/ems_check_map.png)

*Blue: flood in both maps. Orange: flood that this map missed.*

- **Precision:** how much of the mapped flood Copernicus confirms.
- **Recall:** how much of the Copernicus flood this map finds.
- **IoU:** how well the two maps overlap.

The overlap is weak. These areas were more than half flooded, so marking everything as flood already gives an IoU of 0.61. All scores are in [`results/ems_check_scores.csv`](results/ems_check_scores.csv).

## Method

1. Take the median of all May 2022 radar images, separately for each satellite track.
2. Compare each pass from 25 August to 6 September 2022 with May images from the same track.
3. Mark a pixel as flooded if VV fell by at least 3 dB **and** is now below -16 dB.
4. Join the dates: flooded on any date counts as flooded.
5. Separate normal summer water: pixels that also pass the rule in the same weeks of 2021.
6. Remove permanent water, slopes above 5° and patches smaller than 8 pixels (the patch rule is for the map only).

The less strict rule uses a fall of 1 dB and a limit of -12 dB.

## Limits

- **Flood under crops is missed.** Plants can keep the radar signal high.
- **Accuracy is known only for three heavily flooded areas.** It was not tested anywhere else.
- **Irrigated rice and flood can look the same**, in this map and possibly in the Copernicus map.
- **2021 is the only normal year used**, and its rainfall was not checked.
- **The less strict rule adds false flood**, for example a speckled patch in the eastern desert near 27.0°N, 69.2°E (see the picture below).
- **"People living in flooded pixels" is not the number of people affected.**

<details>
<summary>Map made with the less strict rule</summary>

![Flood map made with the less strict rule](images/less_strict_map.png)

*Red: flood. Light blue: normal summer water. Dark blue: permanent water. Grey: radar image.*

</details>

## Run it yourself

You need Node.js 18 or newer, Python 3, and a Google Cloud project registered for Earth Engine.

**1. Install and log in**

```
npm install
python -m pip install -r requirements.txt
python -c "import ee; ee.Authenticate(auth_mode='localhost')"
```

**2. Make the flood map**

```
node sindh_flood_by_date.js YOUR-PROJECT-ID
```

This prints the results and saves `flood_map_by_date.html` and `results_by_date.json`. Open the map the same day, because its links expire. Add `--loose` for the less strict rule, or `--export` to send a GeoTIFF to Google Drive.

**3. Compare it with Copernicus**

Download the Vector Package (.zip) of the **Delineation** product for Larkana, Shikarpur and Jacobabad from [EMSR629](https://mapping.emergency.copernicus.eu/activations/EMSR629) and put the three files in a folder called `ems`. Then run:

```
node sindh_flood_check.js YOUR-PROJECT-ID
node sindh_flood_check.js YOUR-PROJECT-ID --loose
python score_against_ems.py
```

## Files

| File | What it does |
|---|---|
| `sindh_flood_by_date.js` | Makes the flood map and the statistics |
| `sindh_flood_check.js` | Downloads the map at 10 m for the three Copernicus areas |
| `score_against_ems.py` | Calculates the scores and draws the comparison picture |
| `results/` | Statistics for both rules, and the scores |
| `public/` | The project website (one page, no build step) |

## Data

| Data | Earth Engine ID |
|---|---|
| Sentinel-1 radar | `COPERNICUS/S1_GRD` |
| Permanent water | `JRC/GSW1_4/GlobalSurfaceWater` |
| Elevation | `USGS/SRTMGL1_003` |
| Cropland (2021) | `ESA/WorldCover/v200` |
| Population (2020) | `WorldPop/GP/100m/pop` (Earth Engine marks it as deprecated) |

Contains modified Copernicus Sentinel data (2021, 2022). Flood polygons: © European Union, Copernicus Emergency Management Service, EMSR629.

## Related work

[wapor-sindh-floods-2022](https://github.com/Matiz009/wapor-sindh-floods-2022): the rainfall behind the same flood.
