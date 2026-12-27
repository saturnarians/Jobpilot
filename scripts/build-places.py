#!/usr/bin/env python3
"""Rebuilds packages/matching/src/places-data.json from GeoNames (https://www.geonames.org, CC BY 4.0).

Download countryInfo.txt, admin1CodesASCII.txt and cities15000.zip from https://download.geonames.org/export/dump/ into
one folder, then: python3 scripts/build-places.py <folder>
"""
import io
import json
import sys
import unicodedata
import zipfile
from pathlib import Path



def plain(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", text) if not unicodedata.combining(c)).lower()


folder = Path(sys.argv[1])
countries = {}
for line in (folder / "countryInfo.txt").read_text(encoding="utf-8").splitlines():
    if line and not line.startswith("#"):
        row = line.split("\t")
        countries[row[0]] = [row[4], row[8]]  # name, continent
states = []
for line in (folder / "admin1CodesASCII.txt").read_text(encoding="utf-8").splitlines():
    code, _, ascii_name, _ = line.split("\t")
    country, admin1 = code.split(".")
    states.append(f"{country}|{admin1}|{ascii_name}")
rows = []
with zipfile.ZipFile(folder / "cities15000.zip") as archive:
    for line in io.TextIOWrapper(archive.open("cities15000.txt"), encoding="utf-8"):
        row = line.rstrip("\n").split("\t")
        if row[7] != "PPLX":  # a district of a city
            names = row[1] if plain(row[1]) == plain(row[2]) else f"{row[1]}|{row[2]}"  # Köln and Koeln
            rows.append((int(row[14]), f"{row[8]}|{row[10]}|{names}"))
rows.sort(key=lambda item: (-item[0], item[1]))  # biggest first: "London" alone is the one in England
cities = list(dict.fromkeys(text for _, text in rows))
target = Path(__file__).resolve().parent.parent / "packages/matching/src/places-data.json"
target.write_text(json.dumps({"source": "GeoNames, CC BY 4.0", "countries": countries, "states": states, "cities": cities},
                             ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
print(len(countries), "countries,", len(states), "states,", len(cities), "cities,", target.stat().st_size // 1024, "KB")
