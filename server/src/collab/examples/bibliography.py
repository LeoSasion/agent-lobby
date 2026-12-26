"""One request per process. Only the local operator chooses the catalogue file."""
import json
import re
import sys
import time

PUBLIC = {"title", "author", "publisher", "year", "source"}
INPUT = {"item", "scope", "skill", "criteria", "fields", "expiresAt"}
LOCAL_PATH = re.compile(r"(?:^|\s)(?:/|\\|[A-Za-z]:[/\\]|file:)", re.IGNORECASE)


def unique_keys(pairs):
    # Never let repeated keys silently override the local disclosure flag.
    obj = dict(pairs)
    if len(pairs) != len(obj):
        raise ValueError("Duplicate key")
    return obj


def isbn13(value):
    """Check the identifier and normalize ISBN-10 and ISBN-13 to the same key."""
    if not isinstance(value, str):
        return None
    code = value.replace(" ", "").replace("-", "").upper()
    if re.fullmatch(r"[0-9]{9}[0-9X]", code):
        digits = [10 if c == "X" else int(c) for c in code]
        if sum((10 - i) * d for i, d in enumerate(digits)) % 11:
            return None
        prefix = "978" + code[:9]
    elif re.fullmatch(r"(?:978|979)[0-9]{10}", code) and not code.startswith("9790"):
        prefix = code[:12]
    else:
        return None
    check = -sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(prefix)) % 10
    canonical = prefix + str(check)
    return canonical if len(code) == 10 or code == canonical else None


def valid_field(name, value):
    if name == "year":
        return type(value) is int and 0 < value <= 9999
    return (isinstance(value, str) and bool(value.strip()) and value.isprintable()
            and not LOCAL_PATH.search(value))


def lookup(task, filename):
    if (not isinstance(task, dict) or task.keys() != INPUT
            or task["scope"] != "catalog" or task["skill"] != "book.lookup"
            or not isinstance(task["item"], str) or not task["item"].strip()
            or type(task["expiresAt"]) is not int or task["expiresAt"] <= time.time_ns() // 1_000_000):
        return None
    fields = task["fields"]
    wanted = isbn13(task["criteria"])
    if (not wanted or not isinstance(fields, list) or not fields
            or len(set(fields)) != len(fields) or not set(fields) <= PUBLIC):
        return None
    with open(filename, encoding="utf-8") as catalogue:
        rows = json.load(catalogue, object_pairs_hook=unique_keys)
    if not isinstance(rows, list):
        return None

    match = None
    for row in rows:
        if not isinstance(row, dict) or isbn13(row.get("isbn")) != wanted:
            continue
        if row.get("allow") is not True:
            return None
        # Compare every public field, even for a request for just the title.
        current = {name: row[name] for name in PUBLIC if name in row}
        if any(not valid_field(k, v) for k, v in current.items()):
            return None
        if match is not None and match != current:
            return None
        match = current
    if not match or not set(fields) <= match.keys() or task["expiresAt"] <= time.time_ns() // 1_000_000:
        return None
    return {name: match[name] for name in fields}


def main():
    reply = b'{"decline":true}'
    try:
        raw = sys.stdin.buffer.read(48 * 1024 + 1)
        if len(sys.argv) == 2 and len(raw) <= 48 * 1024 and len(raw.splitlines()) == 1:
            result = lookup(json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys), sys.argv[1])
            if result is not None:
                data = json.dumps({"result": result}, ensure_ascii=False).encode("utf-8")
                if len(data) < 32 * 1024:
                    reply = data
    except (OSError, TypeError, ValueError, RecursionError):
        pass  # Do not disclose local file paths or invalid records.
    sys.stdout.buffer.write(reply + b"\n")


if __name__ == "__main__":
    main()
