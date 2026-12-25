"""Compare the flood map with the Copernicus EMSR629 flood polygons.

Needs (see README.md):
  ems/    the three EMSR629 Delineation zip files from Copernicus
  .       the check_*.zip files made by sindh_flood_check.js

Run:
  python score_against_ems.py
Makes:
  results/ems_check_scores.csv and images/ems_check_map.png
"""
import argparse
import re
import zipfile
from pathlib import Path

import geopandas as gpd
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import rasterio
from matplotlib.colors import ListedColormap
from matplotlib.patches import Patch
from rasterio.features import rasterize
from rasterio.io import MemoryFile
from rasterio.transform import from_origin
from shapely import make_valid

AREAS = {"01": "Larkana", "02": "Shikarpur", "03": "Jacobabad"}
RULES = {"strict": "", "less strict": "_loose"}
UTM = 32642   # UTM zone 42N
PIXEL = 10    # metres
KM2 = PIXEL * PIXEL / 1e6

# Values in the "class" layer of the flood map.
FLOOD, PERMANENT_WATER, NO_DATA = 1, 3, 255


def find_one(folder, pattern):
    """Return the one file that fits the pattern."""
    files = sorted(Path(folder).glob(pattern))
    if len(files) != 1:
        raise SystemExit(f"Expected 1 file for {pattern} in {folder}, found {len(files)}.")
    return files[0]


def read_ems(zip_path):
    """Draw the EMS polygons on a 10 m grid. Return flood, valid pixels, grid."""
    with zipfile.ZipFile(zip_path) as z:
        names = z.namelist()

    def layer(kind):
        shp = [n for n in names if re.search(rf"_{kind}_.*\.shp$", n)]
        if len(shp) != 1:
            raise SystemExit(f"Layer {kind} not found in {zip_path}.")
        return gpd.read_file(f"zip://{Path(zip_path).resolve()}!{shp[0]}").to_crs(UTM)

    aoi, flood = layer("areaOfInterestA"), layer("observedEventA")
    images, usual_water = layer("imageFootprintA"), layer("hydrographyA")

    west, south, east, north = aoi.total_bounds
    west, south = np.floor([west / PIXEL, south / PIXEL]) * PIXEL
    east, north = np.ceil([east / PIXEL, north / PIXEL]) * PIXEL
    shape = (int((north - south) / PIXEL), int((east - west) / PIXEL))
    grid = from_origin(west, north, PIXEL, PIXEL)

    def draw(polygons):
        shapes = [(make_valid(g), 1) for g in polygons.geometry]
        if not shapes:
            return np.zeros(shape, bool)
        return rasterize(shapes, out_shape=shape, transform=grid, dtype="uint8") == 1

    # The flood image has the highest source number. "Not Analysed" = clouds etc.
    footprints = images[images.obj_type == "Image Footprint"].sort_values("or_src_id")
    not_analysed = draw(images[images.obj_type == "Not Analysed"])
    valid = draw(aoi) & draw(footprints.tail(1)) & ~not_analysed & ~draw(usual_water)
    return draw(flood), valid, grid


def read_map(zip_path, grid, shape):
    """Join the parts of the downloaded flood map (layer 1 = class)."""
    classes, filled = np.zeros(shape, "uint8"), np.zeros(shape, bool)
    with zipfile.ZipFile(zip_path) as z:
        for name in z.namelist():
            if not name.endswith(".tif"):
                continue
            with MemoryFile(z.read(name)) as memory, memory.open() as part:
                col, row = (int(round(v)) for v in
                            ~grid * (part.transform.c, part.transform.f))
                here = np.s_[row:row + part.height, col:col + part.width]
                classes[here] = part.read(1)
                filled[here] = True
    if not filled.all():
        raise SystemExit(f"{zip_path} does not cover the whole area.")
    return classes


def score(mapped, truth):
    """Compare two True/False lists of pixels."""
    both, only_map = (mapped & truth).sum(), (mapped & ~truth).sum()
    only_ems, dry = (~mapped & truth).sum(), (~mapped & ~truth).sum()
    n = both + only_map + only_ems + dry
    chance = ((both + only_map) * (both + only_ems)
              + (only_ems + dry) * (only_map + dry)) / n ** 2
    return {
        "compared_km2": n * KM2,
        "both_km2": both * KM2,
        "only_map_km2": only_map * KM2,
        "only_ems_km2": only_ems * KM2,
        "dry_both_km2": dry * KM2,
        "precision": both / (both + only_map),
        "recall": both / (both + only_ems),
        "iou": both / (both + only_map + only_ems),
        "kappa": ((both + dry) / n - chance) / (1 - chance),
        # A map that marks everything as flood would get this IoU.
        "iou_if_all_flood": truth.mean(),
    }


def draw_figure(panels, path):
    """Show where the strict map and EMS agree and disagree."""
    colours = ["#FFFFFF", "#DDDDDD", "#2166AC", "#F28E2B", "#7B1FA2"]
    labels = ["Not compared (usual water, not analysed by EMS)", "Dry in both maps",
              "Flood in both maps", "Flood only in EMS (missed by this map)",
              "Flood only in this map"]
    fig, axes = plt.subplots(1, 3, figsize=(10, 3.8))
    for ax, (name, mapped, truth, valid) in zip(axes, panels):
        groups = np.zeros(valid.shape, int)
        groups[valid & ~mapped & ~truth] = 1
        groups[valid & mapped & truth] = 2
        groups[valid & ~mapped & truth] = 3
        groups[valid & mapped & ~truth] = 4
        height, width = (n * PIXEL / 1000 for n in valid.shape)
        ax.imshow(groups, cmap=ListedColormap(colours), vmin=-0.5, vmax=4.5,
                  interpolation="nearest", extent=(0, width, 0, height))
        found = (mapped & truth & valid).sum() / (truth & valid).sum()
        ax.set_title(f"{name}: finds {found:.0%} of EMS flood", fontsize=11, loc="left")
        ax.set(xticks=[], yticks=[], xlim=(0, width), ylim=(0, height))
    axes[0].plot([1.5, 11.5], [-1.6, -1.6], color="black", lw=2, clip_on=False)
    axes[0].text(12.2, -1.6, "10 km", va="center", fontsize=9)
    fig.subplots_adjust(left=0.01, right=0.99, top=0.92, bottom=0.22, wspace=0.04)
    order = [2, 3, 4, 1, 0]
    fig.legend(handles=[Patch(facecolor=colours[i], edgecolor="#999999", label=labels[i])
                        for i in order],
               loc="lower center", ncols=3, fontsize=10, frameon=False)
    fig.savefig(path, dpi=200)
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description="Compare the flood map with EMSR629.")
    parser.add_argument("--ems", default="ems", help="folder with the EMS zip files")
    parser.add_argument("--maps", default=".", help="folder with the check_*.zip files")
    parser.add_argument("--out", default=".", help="folder for results/ and images/")
    args = parser.parse_args()

    rows, panels = [], []
    pooled = {rule: ([], []) for rule in RULES}
    for number, name in AREAS.items():
        print("Comparing", name)
        truth, valid, grid = read_ems(find_one(args.ems, f"*EMSR629_AOI{number}_DEL*vector.zip"))
        maps = {rule: read_map(find_one(args.maps, f"*check_{name}{tag}.zip"), grid, truth.shape)
                for rule, tag in RULES.items()}
        # Both rules are compared on the same pixels.
        strict = maps["strict"]
        valid &= (strict != PERMANENT_WATER) & (strict != NO_DATA)
        for rule, classes in maps.items():
            mapped = classes == FLOOD
            rows.append({"rule": rule, "area": name, **score(mapped[valid], truth[valid])})
            pooled[rule][0].append(mapped[valid])
            pooled[rule][1].append(truth[valid])
        panels.append((name, strict == FLOOD, truth, valid))
    for rule, (mapped, truth) in pooled.items():
        rows.append({"rule": rule, "area": "All three",
                     **score(np.concatenate(mapped), np.concatenate(truth))})

    out = Path(args.out)
    (out / "results").mkdir(parents=True, exist_ok=True)
    (out / "images").mkdir(parents=True, exist_ok=True)
    table = pd.DataFrame(rows).sort_values("rule", ascending=False, kind="stable").round(3)
    table.to_csv(out / "results" / "ems_check_scores.csv", index=False)
    draw_figure(panels, out / "images" / "ems_check_map.png")
    print(table[["rule", "area", "precision", "recall", "iou", "iou_if_all_flood"]]
          .to_string(index=False))


if __name__ == "__main__":
    main()
