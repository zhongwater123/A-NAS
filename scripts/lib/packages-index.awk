# The packages a Packages index of an apt repository lists, one line each in
# the index's order:
#   PACKAGE VERSION ARCHITECTURE FILENAME [SHA256]
# scripts/apt-repository.sh runs it in the Debian 13 image and
# scripts/publish-github.sh on the machine that publishes, so it needs any awk
# and nothing to install: Debian has parsers (python3-debian, libdpkg-perl),
# but neither place has one. It reads the fields above as aptly writes them,
# not every form Debian's control syntax allows, and refuses a record that has
# one of them missing (the SHA-256 may be), empty, folded or twice, as when
# the blank line between two records is lost: then it says which index, and
# exits 2. Callers keep its output only when it succeeds.
function finish() {
  if (!record) return
  if (!("package" in field && "version" in field && "architecture" in field && "filename" in field)) {
    refuse("incomplete package record")
  }
  line = field["package"] " " field["version"] " " field["architecture"] " " field["filename"]
  print line ("sha256" in field ? " " tolower(field["sha256"]) : "")
  delete field
  record = 0
}
function refuse(why) {
  if (!bad) print why " in " FILENAME > "/dev/stderr"
  bad = 1
}
{ sub(/\r$/, "") }
/^[ \t]*$/ { finish(); next }
{ record = 1 }
# A continued line belongs to the field before it.
/^[ \t]/ { if (key != "") refuse("folded " key " field"); next }
{ key = "" }
match(tolower($0), /^(package|version|architecture|filename|sha256):/) {
  key = tolower(substr($0, 1, RLENGTH - 1))
  $0 = substr($0, RLENGTH + 1)
  if (key in field) refuse("repeated " key " field")
  if (NF != 1) refuse("no single value in a " key " field")
  field[key] = $1
}
END { finish(); if (bad) exit 2 }
