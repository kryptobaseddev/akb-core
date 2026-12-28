"""Page ownership on the closed synthetic stores built by host-memory.ts."""
import json
from pathlib import Path
import sqlite3
import sys


def measure(path):
    if any(Path(str(path) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")):
        raise ValueError("Expected a self-contained SQLite file")
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        result = db.execute("PRAGMA integrity_check").fetchall()
        if result != [("ok",)]:
            raise ValueError(result)
        size = db.execute("PRAGMA page_size").fetchone()[0]
        pages = db.execute("PRAGMA page_count").fetchone()[0]
        free = db.execute("PRAGMA freelist_count").fetchone()[0]
        totals = {"table": 0, "index": 0}
        print(path.name, "kind table name bytes unused_bytes")
        # sqlite_schema owns pages but has no row for itself.
        for kind, table, name, allocated, unused in db.execute("""
            SELECT coalesce(s.type,'table'),coalesce(s.tbl_name,d.name),d.name,sum(d.pgsize),sum(d.unused)
            FROM dbstat d LEFT JOIN sqlite_schema s ON s.name=d.name
            GROUP BY d.name ORDER BY 4 DESC,d.name
        """):
            totals[kind] += allocated
            print(kind, table, name, allocated, unused)
        length = path.stat().st_size
        if length != size * pages or length != sum(totals.values()) + size * free:
            raise ValueError("Unaccounted SQLite pages")
        print(json.dumps(dict(file=path.name, file_bytes=length, page_size=size, pages=pages,
                              table_bytes=totals["table"], index_bytes=totals["index"],
                              free_pages=free, free_bytes=free * size, integrity="ok")))
    finally:
        db.close()


for filename in sys.argv[1:]:
    measure(Path(filename))
