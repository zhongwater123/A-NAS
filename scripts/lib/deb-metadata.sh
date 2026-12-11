#!/usr/bin/env bash
# Add the Debian Installed-Size estimate (KiB) to a staged binary package.
# Use apparent sizes, not blocks allocated on this build machine. Count
# regular files and symlinks rounded up to KiB, hard links once, and other
# entries as 1 KiB. DEBIAN is archive metadata, not installed payload.
# See Debian Policy §5.6.20 and dpkg-gencontrol's installed-size scan.
deb_add_installed_size() {
  local root=$1 size
  size=$(find "$root" -path "$root/DEBIAN" -prune -o -printf '%y %s %D:%i\n' | awk '
    $1 == "f" || $1 == "l" {
      if (!seen[$3]++) kib += int(($2 + 1023) / 1024)
      next
    }
    { kib++ }
    END { printf "%.0f\n", kib }
  ') || return
  sed -i '/^Installed-Size:/d' "$root/DEBIAN/control"
  printf 'Installed-Size: %s\n' "$size" >> "$root/DEBIAN/control"
}
