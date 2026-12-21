"""The place table the photo service names cities with (development only).

The photo service finds the nearest GeoNames place of a photo and names it in
Chinese (docs/architecture/photo-memories.md#地点). How a place is named and
which city it counts as are the offline experiment's rules (memories_signals'
PlaceIndex and memories_trips' Destinations, with the skill
geonames-chinese-place-naming): this script runs them once over every place of
cities1000 and writes the answers, so the Go side only looks them up and the
two cannot drift apart. It needs OpenCC (traditional to simplified Chinese):
without it many names would stay traditional, so it refuses to run.

    python -m eval.memories_places_export --geonames <dir with cities1000.zip,
        alternateNamesV2.zip, admin1CodesASCII.txt, admin2Codes.txt> --out places-zh.tsv.gz

One line per place, tab-separated, after a header line:

    id  lat  lon  country  feature  population  parent  destination  destination_name  display_name

- parent: the city a section of a city (PPLX) rolls up to, else empty;
- destination: the key a trip counts the place under (a place ID,
  "admin2:CN.<admin1>.<admin2>", "admin1:<country>.<admin1>", "region:HK");
- destination_name: that destination's name, Chinese without its
  administrative suffix where GeoNames has one;
- display_name: what an event card calls the place itself (Destinations.display).

The file is the same bytes whenever the same table is written (no time or
name in its gzip header), so the pin in deploy/places holds when it is made
again. GeoNames is CC BY 4.0: the product credits it where it shows place
names.
"""

import argparse
import gzip
import io
import os

from eval import memories_signals as signals, memories_trips as trips

HEADER = ("id", "lat", "lon", "country", "feature", "population", "parent", "destination", "destination_name",
          "display_name")


def clean(text):
    """A field without the tab and newline the format splits on."""
    return str(text).replace("\t", " ").replace("\n", " ")


def rows(places, destinations, index):
    """The table's rows for `places`, in GeoNames ID order."""
    for place in sorted(places, key=lambda p: p.id):
        parent = index.parent.get(place.id)
        key = destinations(place)
        yield (place.id, f"{place.lat:.5f}", f"{place.lon:.5f}", place.country, place.feature, place.population,
               parent.id if parent is not None else "", key, destinations.get(key) or "",
               destinations.display(place) or "")


def write(path, table):
    with (open(path, "wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as packed,
          io.TextIOWrapper(packed, encoding="utf-8", newline="\n") as file):
        file.write("\t".join(HEADER) + "\n")
        for row in table:
            file.write("\t".join(clean(value) for value in row) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--geonames", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    if signals.simplified("紐約") == "紐約":
        raise SystemExit("OpenCC is not installed: names would stay in traditional Chinese")
    places = signals.load_places(os.path.join(args.geonames, "cities1000.zip"))
    destinations = trips.load_destinations(args.geonames, places)
    index = signals.PlaceIndex(places)
    table = list(rows(places, destinations, index))
    write(args.out, table)
    unnamed = sum(1 for row in table if not row[8])
    print(f"wrote {len(table)} places to {args.out}; {unnamed} destinations without a name")


if __name__ == "__main__":
    main()
