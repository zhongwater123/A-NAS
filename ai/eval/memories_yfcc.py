"""Locations of camroll photos from YFCC100M's metadata, read page by page (development only).

camroll-yfcc20's JPEGs and metadata.csv carry no location, but YFCC100M's
metadata does. It sits in the public AWS bucket multimedia-commons as one
SQLite file, tools/etc/yfcc100m_dataset.sql (65,644,027,904 bytes), whose
table yfcc100m_dataset has photoid as its INTEGER PRIMARY KEY (the rowid).
Only what the camroll photos need is read: HTTP
range requests walk the table's B-tree from its root to the leaf that holds a
photo's row, and read overflow pages only as far as the location columns.
Pages are cached by number, so the upper levels are read once; a byte budget
and a cap on parallel connections bound the run.

The reader is written out here instead of using SQLite itself (root AGENTS.md asks for
the reason): opening a remote file with the library needs a custom VFS, which Python's
sqlite3 does not offer; apsw does, but it would be a new binary dependency for a one-off
extraction, and memories_yfcc_scan reads leaf pages out of byte ranges that are not a
database SQLite would open. It reads two page types of one known file, and
tests/test_memories_yfcc.py fuzzes it: flipped bytes and cut files either read or raise
the parser's own errors, within the byte budget.

The SQLite file format (https://www.sqlite.org/fileformat2.html): page 1
starts with a 100-byte header (page size at offset 16, reserved bytes per page
at 20); a table interior page (type 5) holds (left child, key) cells and a
right-most pointer; a table leaf page (type 13) holds (payload size, rowid,
payload) cells, payloads larger than the page allows spilling into a chain of
overflow pages. A record is a header of serial types followed by the values.

    python -m eval.memories_yfcc trial --count 100
    python -m eval.memories_yfcc run

Both write camroll-yfcc20/geo.csv (photoid, uid, latitude, longitude,
accuracy; empty when the row has no location or was not found) and skip
photos already in it.
"""

import argparse
import bisect
import concurrent.futures
import csv
import hashlib
import os
import struct
import threading
import time
import urllib.error
import urllib.request

from eval import memories_data

URL = "https://multimedia-commons.s3-us-west-2.amazonaws.com/tools/etc/yfcc100m_dataset.sql"
TABLE = "yfcc100m_dataset"
# Columns of yfcc100m_dataset, from the file's own CREATE TABLE.
COLUMNS = ("photoid", "uid", "unickname", "datetaken", "dateuploaded", "capturedevice", "title", "description",
           "usertags", "machinetags", "longitude", "latitude", "accuracy")
NEEDED = len(COLUMNS)  # up to and including accuracy
BUDGET_BYTES = 300 * 1024 * 1024
CONNECTIONS = 16
GEO_FIELDS = ("photoid", "uid", "latitude", "longitude", "accuracy")


# A b-tree of 2**32 pages with the fewest children per interior page is far shallower;
# a deeper walk means pages point back up (a damaged file) and would never end.
MAX_DEPTH = 64


class BudgetExceeded(RuntimeError):
    pass


class Pages:
    """Reads pages of a SQLite file through read_range(offset, length), caching
    them by number and counting requests and bytes against a budget."""

    def __init__(self, read_range, budget=BUDGET_BYTES):
        self.read_range = read_range
        self.budget = budget
        self.cache = {}
        self.lock = threading.Lock()
        self.requests = 0
        self.bytes = 0
        header = self._read(0, 100)
        if header[:16] != b"SQLite format 3\x00":
            raise ValueError("not a SQLite file")
        size = struct.unpack(">H", header[16:18])[0]
        self.size = 65536 if size == 1 else size
        self.usable = self.size - header[20]

    def _read(self, offset, length):
        with self.lock:
            if self.bytes + length > self.budget:
                raise BudgetExceeded(f"reading {length} more bytes would pass the {self.budget}-byte budget")
            self.requests += 1
            self.bytes += length
        return self.read_range(offset, length)

    def page(self, number):
        with self.lock:
            if number in self.cache:
                return self.cache[number]
        data = self._read((number - 1) * self.size, self.size)
        if len(data) != self.size:
            raise OSError(f"page {number}: got {len(data)} bytes")
        with self.lock:
            self.cache[number] = data
        return data

    def drop(self, number):
        """Forgets a leaf or overflow page, so the cache holds the shared upper levels."""
        with self.lock:
            self.cache.pop(number, None)


def varint(data, offset):
    """SQLite's big-endian varint: (value, next offset)."""
    value = 0
    for i in range(8):
        byte = data[offset + i]
        value = (value << 7) | (byte & 0x7F)
        if byte < 0x80:
            return value, offset + i + 1
    return (value << 8) | data[offset + 8], offset + 9


def serial_size(kind):
    if kind in (0, 8, 9, 10, 11):
        return 0
    if kind <= 6:
        return (0, 1, 2, 3, 4, 6, 8)[kind]
    if kind == 7:
        return 8
    return (kind - 12) // 2 if kind % 2 == 0 else (kind - 13) // 2


def serial_value(kind, raw):
    if kind == 0:
        return None
    if kind in (8, 9):
        return kind - 8
    if 1 <= kind <= 6:
        return int.from_bytes(raw, "big", signed=True)
    if kind == 7:
        return struct.unpack(">d", raw)[0]
    if kind % 2 == 0:
        return bytes(raw)
    return bytes(raw).decode("utf-8", errors="replace")


def btree_header(data, number):
    """(page type, cell pointer offsets, right-most pointer or None) of a b-tree page."""
    start = 100 if number == 1 else 0
    kind = data[start]
    cells = struct.unpack(">H", data[start + 3:start + 5])[0]
    interior = kind in (2, 5)
    head = start + (12 if interior else 8)
    right = struct.unpack(">I", data[start + 8:start + 12])[0] if interior else None
    pointers = [struct.unpack(">H", data[head + 2 * i:head + 2 * i + 2])[0] for i in range(cells)]
    return kind, pointers, right


def local_size(pages, payload):
    """How much of a table leaf cell's payload is on the page (fileformat2: X, M, K)."""
    usable = pages.usable
    most = usable - 35
    if payload <= most:
        return payload
    least = ((usable - 12) * 32 // 255) - 23
    local = least + (payload - least) % (usable - 4)
    return local if local <= most else least


def read_payload(pages, data, offset, payload, wanted):
    """At least `wanted` bytes of a cell's payload starting at data[offset],
    following the overflow chain only as far as needed."""
    local = local_size(pages, payload)
    out = bytearray(data[offset:offset + local])
    if local < payload and len(out) < wanted:
        overflow = struct.unpack(">I", data[offset + local:offset + local + 4])[0]
        while overflow and len(out) < min(wanted, payload):
            page = pages.page(overflow)
            pages.drop(overflow)
            nxt = struct.unpack(">I", page[:4])[0]
            out += page[4:pages.usable]
            overflow = nxt
    return bytes(out[:payload])


def record(blob, count=None):
    """The first `count` values of a record (all when None); a value cut off by
    a short blob ends the list."""
    size, offset = varint(blob, 0)
    kinds = []
    while offset < size and (count is None or len(kinds) < count):
        kind, offset = varint(blob, offset)
        kinds.append(kind)
    body = size
    values = []
    for kind in kinds:
        width = serial_size(kind)
        if body + width > len(blob):
            break
        values.append(serial_value(kind, blob[body:body + width]))
        body += width
    return values


def record_bytes_needed(blob, count):
    """Bytes of a record needed to hold its first `count` values; None when the
    header itself is not complete in blob."""
    size, offset = varint(blob, 0)
    if size > len(blob):
        return None
    total = size
    for _ in range(count):
        if offset >= size:
            break
        kind, offset = varint(blob, offset)
        total += serial_size(kind)
    return total


def root_page(pages, table=TABLE):
    """The table's root page number, from sqlite_master on page 1."""
    data = pages.page(1)
    kind, pointers, _right = btree_header(data, 1)
    if kind != 13:
        raise ValueError("sqlite_master spans more than one page; not handled")
    for pointer in pointers:
        payload, offset = varint(data, pointer)
        _rowid, offset = varint(data, offset)
        values = record(read_payload(pages, data, offset, payload, payload))
        if values[0] == "table" and values[1] == table:
            # A damaged record can decode rootpage as text, a blob or a float.
            if type(values[3]) is not int or values[3] < 1:
                raise ValueError(f"root page of {table} is not a page number: {values[3]!r}")
            return values[3]
    raise ValueError(f"no table {table}")


def find(pages, root, rowid, count=NEEDED):
    """The first `count` columns of the row with this rowid, or None when absent."""
    number = root
    for _level in range(MAX_DEPTH):
        data = pages.page(number)
        kind, pointers, right = btree_header(data, number)
        if kind == 5:
            keys = []
            children = []
            for pointer in pointers:
                child = struct.unpack(">I", data[pointer:pointer + 4])[0]
                key, _end = varint(data, pointer + 4)
                children.append(child)
                keys.append(key)
            index = bisect.bisect_left(keys, rowid)
            number = children[index] if index < len(keys) else right
            continue
        if kind != 13:
            raise ValueError(f"page {number} has type {kind}")
        pages.drop(number)
        for pointer in pointers:
            payload, offset = varint(data, pointer)
            key, offset = varint(data, offset)
            if key != rowid:
                continue
            # The record header (one varint per column) fits in 128 bytes; it says how
            # far into the payload the wanted columns end.
            head = read_payload(pages, data, offset, payload, min(payload, 128))
            wanted = record_bytes_needed(head, count) or payload
            values = record(read_payload(pages, data, offset, payload, wanted), count)
            values[0] = rowid  # an INTEGER PRIMARY KEY is stored as NULL: the rowid is the value
            return dict(zip(COLUMNS[:count], values, strict=False))
        return None
    raise ValueError(f"b-tree from page {root} deeper than {MAX_DEPTH} levels; a damaged or looping file")


def http_range(url=URL, retries=4, timeout=60):
    def read(offset, length):
        request = urllib.request.Request(url, headers={"Range": f"bytes={offset}-{offset + length - 1}",  # noqa: S310  the dataset's https URL
                                                       "User-Agent": "anas-eval"})
        for attempt in range(retries):
            try:
                with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310  the public bucket
                    # A server that ignores Range answers 200 with the whole 65 GB file.
                    if response.status != 206:
                        raise ValueError(f"asked for bytes {offset}+{length}, got HTTP {response.status}, not a part")
                    data = response.read(length + 1)
                if len(data) != length:
                    raise ConnectionError(f"asked for {length} bytes at {offset}, got {len(data)}")
                return data
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if attempt == retries - 1:
                    raise
                time.sleep(2 ** attempt)
        raise OSError("unreachable")
    return read


def number(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def geo_row(photo_id, row):
    """A geo.csv row: latitude and longitude only when both parse and are not 0, 0."""
    if row is None:
        return {"photoid": photo_id, "uid": "", "latitude": "", "longitude": "", "accuracy": ""}
    lat, lon = number(row.get("latitude")), number(row.get("longitude"))
    located = lat is not None and lon is not None and not (lat == 0 and lon == 0)
    return {"photoid": photo_id, "uid": row.get("uid") or "", "latitude": lat if located else "",
            "longitude": lon if located else "", "accuracy": row.get("accuracy") if located else ""}


def geo_path(base=None):
    return os.path.join(memories_data.root(base), "geo.csv")


def done_ids(path):
    if not os.path.exists(path):
        return set()
    with open(path, encoding="utf-8", newline="") as file:
        return {row["photoid"] for row in csv.DictReader(file)}


def camroll_ids(base=None):
    """(user, photo ID) of every camroll photo listed so far."""
    return [(user, photo_id) for user in memories_data.users(base)
            for photo_id, _when in memories_data.read_metadata(os.path.join(memories_data.root(base), user, "metadata.csv"))]


def lookup(pages, root, todo, out_path, connections=CONNECTIONS):
    """Looks up (user, photo ID) pairs with `connections` in parallel, appending
    to out_path as rows come back; returns per-photo stats."""
    new = not os.path.exists(out_path)
    lock = threading.Lock()
    stats = {"photos": 0, "found": 0, "located": 0, "uid_mismatch": 0}
    with open(out_path, "a", encoding="utf-8", newline="") as file:
        writer = csv.DictWriter(file, GEO_FIELDS)
        if new:
            writer.writeheader()

        def one(item):
            user, photo_id = item
            row = find(pages, root, int(photo_id))
            result = geo_row(photo_id, row)
            with lock:
                writer.writerow(result)
                stats["photos"] += 1
                stats["found"] += row is not None
                stats["located"] += result["latitude"] != ""
                stats["uid_mismatch"] += row is not None and (row.get("uid") or "").replace("@", "_") != user
            return result

        with concurrent.futures.ThreadPoolExecutor(max_workers=connections) as pool:
            list(pool.map(one, todo))
    return stats


def sample(items, count):
    return sorted(items, key=lambda item: hashlib.sha256(item[1].encode()).hexdigest())[:count]


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    trial = sub.add_parser("trial", help="look up a fixed sample and report the cost")
    trial.add_argument("--count", type=int, default=100)
    sub.add_parser("run", help="look up every camroll photo not in geo.csv yet")
    for command in sub.choices.values():
        command.add_argument("--budget-mb", type=float, default=BUDGET_BYTES / 1024 / 1024)
        command.add_argument("--connections", type=int, default=CONNECTIONS)
    args = parser.parse_args()

    out = geo_path()
    everything = camroll_ids()
    done = done_ids(out)
    todo = [item for item in everything if item[1] not in done]
    if args.command == "trial":
        todo = sample(todo, args.count)
    pages = Pages(http_range(), budget=int(args.budget_mb * 1024 * 1024))
    started = time.monotonic()
    root = root_page(pages)
    try:
        stats = lookup(pages, root, todo, out, min(args.connections, CONNECTIONS))
    except BudgetExceeded as error:
        print(f"stopped: {error}")
        stats = None
    elapsed = time.monotonic() - started
    per = max(1, len(todo))
    print(f"root page {root}, page size {pages.size}; {len(todo)} photos in {elapsed:.0f} s, "
          f"{pages.requests} requests, {pages.bytes / 1024 / 1024:.1f} MB")
    if stats:
        print(f"found {stats['found']}, located {stats['located']}, uid mismatches {stats['uid_mismatch']}; "
              f"per photo {pages.requests / per:.1f} requests, {pages.bytes / per / 1024:.1f} KB, {elapsed / per:.2f} s")
        rest = len(everything) - len(done) - len(todo)
        if rest > 0:
            print(f"the other {rest} photos at this rate: about {rest * elapsed / per / 60:.0f} min, "
                  f"{rest * pages.bytes / per / 1024 / 1024:.0f} MB")


if __name__ == "__main__":
    main()
