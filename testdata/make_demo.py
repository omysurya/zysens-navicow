#!/usr/bin/env python3
"""Rebuild the sample SQLite databases used for manual NaviCow testing.

Run from the repository root:

    python3 testdata/make_demo.py
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

HERE = Path(__file__).parent
DEMO = HERE / "demo.sqlite"
LEGACY = HERE / "legacy.sqlite"
IMPORT_DIR = HERE / "import"

CUSTOMERS = [
    ("Ada Lovelace", "ada@example.com", "+44 20 7946 0001", 120.5, 1, "2024-01-01 10:00:00"),
    ("Grace Hopper", "grace@example.com", "+1 202 555 0102", 80.0, 1, "2024-01-03 11:30:00"),
    ("Linus Torvalds", "linus@example.com", None, 0.0, 0, "2024-01-05 09:15:00"),
    ("Margaret Hamilton", "margaret@example.com", "+1 617 555 0110", 250.75, 1, "2024-01-07 14:05:00"),
    ("Alan Turing", "alan@example.com", "+44 20 7946 0002", 42.0, 1, "2024-01-09 16:45:00"),
    ("Barbara Liskov", "barbara@example.com", None, 310.0, 1, "2024-01-11 08:20:00"),
    ("Ken Thompson", "ken@example.com", "+1 201 555 0103", 15.25, 1, "2024-01-13 12:10:00"),
    ("Radia Perlman", "radia@example.com", "+1 617 555 0111", 99.99, 1, "2024-01-15 17:35:00"),
    ("Edsger Dijkstra", "edsger@example.com", None, 5.0, 0, "2024-01-17 10:55:00"),
    ("Donald Knuth", "donald@example.com", "+1 650 555 0120", 500.0, 1, "2024-01-19 09:00:00"),
    ("Frances Allen", "frances@example.com", "+1 914 555 0131", 75.5, 1, "2024-01-21 13:25:00"),
    ("Tim Berners-Lee", "tim@example.com", "+44 20 7946 0003", 60.0, 1, "2024-01-23 15:40:00"),
    ("Jean Bartik", "jean@example.com", None, 22.0, 0, "2024-01-25 11:05:00"),
    ("Dennis Ritchie", "dennis@example.com", "+1 908 555 0144", 18.75, 1, "2024-01-27 08:45:00"),
    ("Katherine Johnson", "katherine@example.com", "+1 757 555 0155", 400.0, 1, "2024-01-29 10:15:00"),
    ("Anita Borg", "anita@example.com", "+1 408 555 0166", 88.0, 1, "2024-01-31 12:50:00"),
    ("John McCarthy", "john@example.com", None, 7.5, 0, "2024-02-02 09:35:00"),
    ("Shafi Goldwasser", "shafi@example.com", "+1 617 555 0112", 145.0, 1, "2024-02-04 14:20:00"),
    ("Leslie Lamport", "leslie@example.com", "+1 650 555 0121", 260.5, 1, "2024-02-06 16:10:00"),
    ("Adele Goldberg", "adele@example.com", None, 33.0, 0, "2024-02-08 11:45:00"),
    ("Guido van Rossum", "guido@example.com", "+31 20 555 0177", 123.45, 1, "2024-02-10 08:30:00"),
    ("James Gosling", "james@example.com", "+1 403 555 0188", 210.0, 1, "2024-02-12 15:55:00"),
    ("Anita Hill", "anitah@example.com", None, 12.0, 0, "2024-02-14 10:40:00"),
    ("Bjarne Stroustrup", "bjarne@example.com", "+45 33 555 0199", 340.0, 1, "2024-02-16 13:05:00"),
    ("Sophie Wilson", "sophie@example.com", "+44 1223 555 0200", 54.0, 1, "2024-02-18 09:50:00"),
    ("Rasmus Lerdorf", "rasmus@example.com", None, 9.99, 0, "2024-02-20 17:15:00"),
    ("Yukihiro Matsumoto", "matz@example.com", "+81 3 5550 0211", 175.25, 1, "2024-02-22 11:20:00"),
    ("Lynn Conway", "lynn@example.com", "+1 734 555 0222", 640.0, 1, "2024-02-24 14:35:00"),
    ("Vint Cerf", "vint@example.com", None, 48.5, 1, "2024-02-26 10:05:00"),
    ("Mary Wilkes", "mary@example.com", "+44 131 555 0233", 26.0, 0, "2024-02-28 12:30:00"),
]

STATUSES = ["pending", "paid", "shipped", "paid", "cancelled", "shipped"]

CUSTOMER_SQL = """
CREATE TABLE customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  phone TEXT,
  balance REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_customers_name ON customers(name);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  total REAL NOT NULL,
  status TEXT NOT NULL,
  placed_at TEXT NOT NULL
);
CREATE INDEX idx_orders_customer ON orders(customer_id);
CREATE TABLE audit_log (message TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE VIEW active_customers AS
  SELECT id, name, email, balance FROM customers WHERE active = 1;
"""


def build_demo() -> None:
    if DEMO.exists():
        DEMO.unlink()
    connection = sqlite3.connect(DEMO)
    connection.executescript(CUSTOMER_SQL)
    connection.executemany(
        "INSERT INTO customers (name, email, phone, balance, active, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        CUSTOMERS,
    )
    orders = []
    for index in range(60):
        customer_id = (index % len(CUSTOMERS)) + 1
        total = round(12.5 + (index * 7.35) % 480, 2)
        status = STATUSES[index % len(STATUSES)]
        day = 1 + (index % 28)
        placed = f"2024-{3 + index // 40:02d}-{day:02d} 10:{index % 60:02d}:00"
        orders.append((customer_id, total, status, placed))
    connection.executemany(
        "INSERT INTO orders (customer_id, total, status, placed_at) VALUES (?, ?, ?, ?)",
        orders,
    )
    connection.executemany(
        "INSERT INTO audit_log (message, created_at) VALUES (?, ?)",
        [
            ("database created", "2024-01-01 09:59:00"),
            ("nightly export finished", "2024-02-01 02:00:00"),
            ("row limit raised to 200", "2024-03-01 08:30:00"),
            ("manual review completed", "2024-04-01 16:45:00"),
        ],
    )
    connection.commit()
    connection.close()


def build_legacy() -> None:
    """An older copy that demonstrates structure and data sync."""
    if LEGACY.exists():
        LEGACY.unlink()
    connection = sqlite3.connect(LEGACY)
    connection.executescript(
        """
        CREATE TABLE customers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT UNIQUE,
          balance REAL NOT NULL DEFAULT 0,
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );
        CREATE TABLE legacy_notes (id INTEGER PRIMARY KEY, note TEXT);
        """
    )
    rows = []
    for index, customer in enumerate(CUSTOMERS[:25], start=0):
        name, email, _phone, balance, active, created_at = customer
        if index == 6:  # drift for the data sync demo
            name = "Ken Thompson (old)"
            balance = 15.25 + 100
        rows.append((name, email, balance, active, created_at))
    connection.executemany(
        "INSERT INTO customers (name, email, balance, active, created_at)"
        " VALUES (?, ?, ?, ?, ?)",
        rows,
    )
    connection.execute(
        "INSERT INTO customers (id, name, email, balance, active, created_at)"
        " VALUES (999, 'Ghost Customer', 'ghost@example.com', 99.0, 1, '2024-01-02 00:00:00')"
    )
    connection.executemany(
        "INSERT INTO legacy_notes (id, note) VALUES (?, ?)",
        [(1, "remove me during sync"), (2, "also removable")],
    )
    connection.commit()
    connection.close()


def build_imports() -> None:
    IMPORT_DIR.mkdir(exist_ok=True)

    (IMPORT_DIR / "products.csv").write_text(
        "id,name,category,price,stock\n"
        "1,Mechanical keyboard,Hardware,89.90,12\n"
        "2,USB-C hub,Hardware,34.50,0\n"
        "3,Standing desk,Furniture,399.00,4\n"
        "4,Monitor arm,Hardware,79.00,7\n"
        "5,Ergonomic chair,Furniture,249.99,3\n"
        "6,Webcam,Hardware,59.00,\n"
        "7,Notebook,Stationery,4.25,120\n"
        "8,Pen (black),Stationery,1.50,400\n",
        encoding="utf-8",
    )

    (IMPORT_DIR / "cities_semicolon.csv").write_text(
        "id;city;country;population\n"
        "1;Jakarta;Indonesia;10562088\n"
        "2;Bandung;Indonesia;2444160\n"
        "3;Yogyakarta;Indonesia;422732\n"
        "4;Surabaya;Indonesia;2874314\n",
        encoding="utf-8",
    )

    products = [
        {"id": 1, "name": "Keyboard", "price": 89.9, "tags": ["input"]},
        {"id": 2, "name": "Monitor", "price": 249.0, "tags": ["display", "4k"]},
        {"id": 3, "name": "Mouse", "price": 39.5, "tags": ["input"]},
    ]
    (IMPORT_DIR / "products.json").write_text(
        json.dumps(products, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )

    with (IMPORT_DIR / "events.ndjson").open("w", encoding="utf-8") as handle:
        for index in range(1, 6):
            handle.write(
                json.dumps(
                    {
                        "id": index,
                        "kind": "signup" if index % 2 else "purchase",
                        "amount": index * 12.5,
                        "note": None if index % 3 == 0 else f"sample {index}",
                    }
                )
                + "\n"
            )

    (IMPORT_DIR / "notes.sql").write_text(
        "-- Small script for the SQL import option.\n"
        "CREATE TABLE notes (\n"
        "  id INTEGER PRIMARY KEY,\n"
        "  body TEXT NOT NULL,\n"
        "  created_at TEXT\n"
        ");\n"
        "INSERT INTO notes (id, body, created_at) VALUES\n"
        "  (1, 'hello; this semicolon is inside a string', '2024-05-01 09:00:00'),\n"
        "  (2, 'second note', '2024-05-02 10:30:00');\n",
        encoding="utf-8",
    )


def main() -> None:
    build_demo()
    build_legacy()
    build_imports()
    print(f"wrote {DEMO}")
    print(f"wrote {LEGACY}")
    print(f"wrote fixtures in {IMPORT_DIR}")


if __name__ == "__main__":
    main()
