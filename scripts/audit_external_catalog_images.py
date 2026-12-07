#!/usr/bin/env python3
"""Read-only external catalogue image identity and duplicate audit.

Downloads only the 74 external image URLs referenced by data/catalog.js.
Never edits the catalogue or publishes downloaded files. Produces JSON/CSV
with HTTP metadata, SHA-256 and perceptual hashes for manual review.
"""
import csv, hashlib, io, json, os, re, sys, time
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "data/catalog.js"
OUT = ROOT / "artifacts/external-image-audit"
OUT.mkdir(parents=True, exist_ok=True)
MAX_BYTES = 20 * 1024 * 1024
TIMEOUT = 35
DELAY = 2.5
WIKIMEDIA_DELAY = 12.0
MAX_RETRIES = 4
USER_AGENT = "AlmendrasDeMalaga-ImageIdentityAudit/1.1 (+https://github.com/jmlopez0211-web/almendras-de-malaga; read-only audit)"

def phash(image, hash_size=8, highfreq_factor=4):
    size = hash_size * highfreq_factor
    image = ImageOps.exif_transpose(image).convert("L").resize((size, size), Image.Resampling.LANCZOS)
    pixels = list(image.getdata())
    n = size
    # DCT-II, low-frequency 8x8 coefficients.
    import math
    coeffs = []
    for u in range(hash_size):
        for v in range(hash_size):
            total = 0.0
            au = math.sqrt(1/n) if u == 0 else math.sqrt(2/n)
            av = math.sqrt(1/n) if v == 0 else math.sqrt(2/n)
            for x in range(n):
                cx = math.cos((2*x+1)*u*math.pi/(2*n))
                for y in range(n):
                    total += pixels[x*n+y] * cx * math.cos((2*y+1)*v*math.pi/(2*n))
            coeffs.append(au*av*total)
    med = sorted(coeffs[1:])[len(coeffs[1:])//2]
    bits = sum((1 << i) for i,c in enumerate(coeffs) if c > med)
    return f"{bits:016x}"

raw = CATALOG.read_text(encoding="utf-8")
match = re.match(r"\s*window\.PRODUCTS\s*=\s*(\{.*\})\s*;?\s*$", raw, re.S)
if not match:
    raise SystemExit("Cannot parse window.PRODUCTS JSON")
products = json.loads(match.group(1))
items = []
seen = set()
for product_id, p in products.items():
    url = p.get("image") or ""
    if not url.startswith(("http://", "https://")) or url in seen:
        continue
    seen.add(url)
    items.append({"product_id": product_id, "product_name": p.get("name",""), "image_url": url,
                  "source_url": p.get("imageSource",""), "credit": p.get("imageCredit",""),
                  "license": p.get("imageLicense","")})

results=[]

def write_reports(rows):
    exact={}
    for result in rows:
        if result["sha256"]:
            exact.setdefault(result["sha256"],[]).append(result["product_id"])
    exact_groups=[v for v in exact.values() if len(v)>1]
    ok=[result for result in rows if result["phash"]]
    near=[]
    for ix,a in enumerate(ok):
        for b in ok[ix+1:]:
            d=(int(a["phash"],16)^int(b["phash"],16)).bit_count()
            if d<=8:
                near.append({"a":a["product_id"],"b":b["product_id"],"hamming_distance":d})
    summary={"catalog_products":len(products),"external_unique_urls":len(items),"processed":len(rows),
      "download_ok":sum(result["status"]=="ok" for result in rows),
      "download_errors":sum(result["status"]=="error" for result in rows),
      "exact_duplicate_groups":exact_groups,"perceptual_candidates":near,
      "method":"SHA-256 exact byte comparison; pHash 64-bit candidate detection (Hamming <= 8). Perceptual candidates require human confirmation.",
      "automatic_catalog_changes":0}
    (OUT/"external-image-audit.json").write_text(json.dumps({"summary":summary,"images":rows},ensure_ascii=False,indent=2),encoding="utf-8")
    fields=["index","product_id","product_name","status","bytes","width","height","sha256","phash","image_url","final_url","source_url","credit","license","content_type","error"]
    with (OUT/"external-image-audit.csv").open("w",newline="",encoding="utf-8-sig") as f:
        w=csv.DictWriter(f,fieldnames=fields,extrasaction="ignore"); w.writeheader(); w.writerows(rows)
    return summary

for i,item in enumerate(items,1):
    row=dict(item, index=i, status="pending", final_url="", content_type="", bytes=0,
             sha256="", phash="", width=None, height=None, error="")
    try:
        req=Request(item["image_url"], headers={"User-Agent":USER_AGENT, "Accept":"image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8"})
        # Retry transient server errors and rate limits with exponential backoff.
        for attempt in range(MAX_RETRIES + 1):
            try:
                with urlopen(req, timeout=TIMEOUT) as response:
                    row["final_url"]=response.geturl()
                    row["content_type"]=response.headers.get("Content-Type","").split(";")[0].strip().lower()
                    data=response.read(MAX_BYTES+1)
                break
            except HTTPError as exc:
                if exc.code not in (429, 500, 502, 503, 504) or attempt >= MAX_RETRIES:
                    raise
                retry_after = exc.headers.get("Retry-After")
                try:
                    wait = max(30, int(retry_after)) if retry_after else 300 * (2 ** attempt)
                except ValueError:
                    wait = 300 * (2 ** attempt)
                print("Rate/server limit for %s; retry %s/%s in %ss" % (item["product_id"], attempt+1, MAX_RETRIES, wait), flush=True)
                time.sleep(wait)
        if len(data)>MAX_BYTES:
            raise ValueError(f"Image exceeds {MAX_BYTES} bytes")
        row["bytes"]=len(data)
        row["sha256"]=hashlib.sha256(data).hexdigest()
        with Image.open(io.BytesIO(data)) as im:
            im.load()
            row["width"],row["height"]=im.size
            row["phash"]=phash(im)
        row["status"]="ok"
    except Exception as e:
        row["status"]="error"
        row["error"]=f"{type(e).__name__}: {e}"[:500]
    results.append(row)
    write_reports(results)
    print("[" + str(i) + "/" + str(len(items)) + "] " + row["status"] + " " + item["product_id"] + " " + row["sha256"][:12] + " " + row["error"], flush=True)
    host=urlparse(item["image_url"]).hostname or ""
    time.sleep(WIKIMEDIA_DELAY if host.endswith("wikimedia.org") else DELAY)

# Final summary is already written incrementally; print the complete totals.
print("SUMMARY "+json.dumps(write_reports(results),ensure_ascii=False),flush=True)
