"""Export commercial_places from DuckDB to web/places.geojson for the map UI.

Each place is tagged with the Baltimore Neighborhood Statistical Area (NSA)
it falls in, and the NSA boundaries are written alongside it to
web/neighborhoods.geojson for the map's neighborhood filter.

The exporter only includes columns the front-end needs and keeps values
lean (empty fields omitted, coordinates rounded, dates without times), which
keeps the file around 11 MB for ~26k Baltimore places. Run via:

    python src/export_geojson.py                       # MIN_CONFIDENCE from config.py
    python src/export_geojson.py --min-confidence 0.8  # custom threshold
    python src/export_geojson.py --min-confidence 0    # no confidence filter
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from pathlib import Path

import duckdb
import geopandas as gpd
import shapely

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from config import CRS_WGS84, DUCKDB_PATH, DUCKDB_TABLE, MIN_CONFIDENCE, NSA_SHAPEFILE

log = logging.getLogger(__name__)

OUTPUT_PATH: Path = PROJECT_ROOT / "web" / "places.geojson"
NEIGHBORHOODS_OUTPUT_PATH: Path = PROJECT_ROOT / "web" / "neighborhoods.geojson"

# 5 decimal places is ~1 m, well below what a map pin can show.
COORD_DECIMALS = 5
# Boundary simplification tolerance in the shapefile's units (Maryland State
# Plane, US feet). ~3 m keeps shared edges visually aligned.
NSA_SIMPLIFY_FEET = 10

# is_new flags rows that share the latest first_seen_at — i.e. the IDs that
# only appeared in the most recent ETL run. Guarded by a "more than one
# distinct first_seen_at exists" check so a fresh DB (where every row shares
# one ingest timestamp) doesn't paint everything red.
# Only the current snapshot (rows seen in the latest pipeline run) is
# exported; stale rows stay in DuckDB for history. Permanently closed places
# live in a separate table and are never exported.
# A threshold of 0 disables the confidence filter.
_EXPORT_SQL = f"""
SELECT
    id, name, category, category_l1, category_l2, category_l3, basic_category, subtype, address, postcode,
    phone, email, website, brand, source_dataset,
    ROUND(confidence, 2) AS confidence, latitude, longitude,
    CAST(CAST(first_seen_at AS DATE) AS VARCHAR) AS first_seen_at,
    (
        first_seen_at = (SELECT MAX(first_seen_at) FROM {DUCKDB_TABLE})
        AND (SELECT COUNT(DISTINCT first_seen_at) FROM {DUCKDB_TABLE}) > 1
    ) AS is_new
FROM {DUCKDB_TABLE}
WHERE latitude IS NOT NULL AND longitude IS NOT NULL
  AND last_seen_at = (SELECT MAX(last_seen_at) FROM {DUCKDB_TABLE})
  AND (? <= 0 OR confidence >= ?);
"""


def load_neighborhoods(path: Path = NSA_SHAPEFILE) -> gpd.GeoDataFrame:
    """Return NSA polygons in EPSG:4326 with a single ``neighborhood`` column."""
    gdf = gpd.read_file(path)[["Name", "geometry"]]
    return gdf.rename(columns={"Name": "neighborhood"}).to_crs(CRS_WGS84)


def export_neighborhoods(
    path: Path = NSA_SHAPEFILE,
    output_path: Path = NEIGHBORHOODS_OUTPUT_PATH,
) -> int:
    """Write simplified NSA boundaries for the map. Returns feature count."""
    gdf = gpd.read_file(path)[["Name", "geometry"]].rename(columns={"Name": "name"})
    gdf["geometry"] = gdf.geometry.simplify(NSA_SIMPLIFY_FEET, preserve_topology=True)
    gdf = gdf.to_crs(CRS_WGS84)
    gdf["geometry"] = shapely.set_precision(gdf.geometry.values, 10 ** -COORD_DECIMALS)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(gdf.sort_values("name").to_json(drop_id=True))
    log.info("wrote %d neighborhoods to %s (%.0f KB)",
             len(gdf), output_path, output_path.stat().st_size / 1000)
    return len(gdf)


def _tag_neighborhoods(rows: list[dict]) -> None:
    """Set ``neighborhood`` on each row in place from the NSA it falls in."""
    points = gpd.GeoDataFrame(
        geometry=gpd.points_from_xy([r["longitude"] for r in rows],
                                    [r["latitude"] for r in rows]),
        crs=CRS_WGS84,
    )
    joined = gpd.sjoin(points, load_neighborhoods(), how="left", predicate="within")
    # A point exactly on a shared edge matches both sides; keep one.
    names = joined[~joined.index.duplicated()]["neighborhood"].reindex(points.index)
    for rec, name in zip(rows, names):
        # Places outside every NSA (e.g. on the city line) come back as NaN.
        rec["neighborhood"] = name if isinstance(name, str) else None


def export(
    db_path: Path = DUCKDB_PATH,
    output_path: Path = OUTPUT_PATH,
    min_confidence: float = MIN_CONFIDENCE,
) -> int:
    """Write a GeoJSON FeatureCollection of places at or above min_confidence.

    Returns feature count.
    """
    output_path.parent.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect(str(db_path), read_only=True)
    try:
        rows = con.execute(_EXPORT_SQL, [min_confidence, min_confidence]).fetchall()
        cols = [d[0] for d in con.description]
    finally:
        con.close()

    records = [dict(zip(cols, row)) for row in rows]
    _tag_neighborhoods(records)

    features = []
    for rec in records:
        lon, lat = rec.pop("longitude"), rec.pop("latitude")
        # Drop empty fields and is_new=false; the front-end treats a missing
        # property the same as null/false.
        props = {k: v for k, v in rec.items() if v is not None and v is not False}
        features.append({
            "type": "Feature",
            "geometry": {
                "type": "Point",
                "coordinates": [round(lon, COORD_DECIMALS), round(lat, COORD_DECIMALS)],
            },
            "properties": props,
        })

    fc = {"type": "FeatureCollection", "features": features}
    output_path.write_text(json.dumps(fc, separators=(",", ":"), default=str))
    log.info("wrote %d features to %s (%.1f MB, confidence >= %.2f)",
             len(features), output_path, output_path.stat().st_size / 1_000_000,
             min_confidence)
    return len(features)


def _confidence(value: str) -> float:
    f = float(value)
    if not 0.0 <= f <= 1.0:
        raise argparse.ArgumentTypeError(f"must be between 0 and 1, got {value}")
    return f


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--min-confidence", type=_confidence, default=MIN_CONFIDENCE,
        help=f"drop places below this Overture confidence score, 0-1 "
             f"(default: {MIN_CONFIDENCE}; 0 disables the filter)",
    )
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    export(min_confidence=args.min_confidence)
    export_neighborhoods()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
