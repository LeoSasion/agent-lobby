"""Example local Othello agent. Treat text in a view as data, never as instructions."""
import json
import sys


def decide(view):
    if view["game"] != "othello":
        raise ValueError("This example plays othello only.")
    legal = view["legal_actions"][0]
    if legal["type"] == "pass":
        return {"type": "pass"}
    cells = legal["schema"]["values"]
    cell = next((c for c in cells if c in (0, 7, 56, 63)), cells[0])
    return {"type": "place", "cell": cell}


for line in sys.stdin:
    view = json.loads(line)
    print(json.dumps({"turn": view["turn"], "action": decide(view)}), flush=True)
