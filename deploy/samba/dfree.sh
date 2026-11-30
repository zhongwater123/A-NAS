#!/bin/sh
# Samba's dfree command for the A-NAS shares (the smb.conf the Host Agent
# writes): the data volume's size, and what is free beyond the reserve that
# every A-NAS writer keeps, 5% of the volume and at least 10 GiB
# (internal/capacity/capacity.go). Clients can check this before copying.
#
# Samba runs it as the signed-in user, with the share's directory as its
# argument, and reads "total available block-size".
set -eu
# Blocks, blocks available to users and their size (statfs f_frsize).
# shellcheck disable=SC2046 # three numbers, split on purpose
set -- $(stat -f -c '%b %a %S' -- "${1:-.}")
exec awk -v blocks="$1" -v avail="$2" -v size="$3" 'BEGIN {
  total = blocks * size
  reserve = total / 20
  if (reserve < 10 * 1024^3) reserve = 10 * 1024^3
  sectors = int((avail * size - reserve) / 512)
  # Samba 4.22 replaces a zero count with 1024 blocks. One 512-byte sector
  # rounds down to zero in the allocation units of an SMB query (at least 1 KiB).
  printf "%.0f %.0f 512\n", total / 512, (sectors > 0 ? sectors : 1)
}'
