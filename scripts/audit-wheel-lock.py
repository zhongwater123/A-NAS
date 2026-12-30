"""Present a wheel lock to pip-audit under its packages' upstream release versions.

Advisories name public versions. pip-audit skips a pin it cannot look up: a
direct wheel URL, and a local version such as torch==2.14.1+cpu of PyTorch's
own index.
"""

import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name, parse_wheel_filename
from packaging.version import Version

for line in Path(sys.argv[1]).read_text(encoding="utf-8").splitlines():
    if " @ " in line and not line.lstrip().startswith("#"):
        requirement = Requirement(line.removesuffix("\\").strip())
        name, version, _, _ = parse_wheel_filename(Path(unquote(urlsplit(requirement.url).path)).name)
        if name != canonicalize_name(requirement.name) or requirement.marker or requirement.extras:
            raise ValueError(f"unsupported direct wheel pin: {line}")
        line = f"{name}=={version.public}" + (" " + "\\" if line.endswith("\\") else "")
    elif not line.startswith((" ", "#")):
        name, _, version = line.removesuffix("\\").strip().partition("==")
        if "+" in version:
            line = f"{name}=={Version(version).public}" + (" " + "\\" if line.endswith("\\") else "")
    print(line)
