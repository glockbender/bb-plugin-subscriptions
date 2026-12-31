"""Answers the same questions as the plugin with mothership's own module."""

import fnmatch
import json
import sys

sys.path.insert(0, sys.argv[1])
from delegation import subscriptions as s  # noqa: E402

asked = json.load(sys.stdin)
home = asked["home"]
answer = {"books": [], "refusals": [], "names": [], "addresses": []}


def book(path):
    try:
        found = s.load(path, home)
    except s.FileError:
        return "refused"
    if found is None:
        return None
    return [
        {
            "name": x.name, "client": x.client, "profile": x.profile, "purpose": x.purpose,
            "allow": x.allow, "deny": x.deny, "denyRemote": x.deny_remote, "stop": found.stop(x),
        }
        for x in found.subscriptions
    ]  # fmt: skip


for path in asked["files"]:
    answer["books"].append(book(path))
for path, place in asked["places"]:
    answer["refusals"].append(s.folder_refusal(s.load(path, home).subscriptions[0], place))
for name, pattern in asked["names"]:
    answer["names"].append(fnmatch.fnmatchcase(name, pattern))
for address in asked["addresses"]:
    try:
        found = s.reduce_address(address)
        answer["addresses"].append(found and {"host": found[0], "path": found[1]})
    except s.RemoteError:
        answer["addresses"].append("refused")
json.dump(answer, sys.stdout)
