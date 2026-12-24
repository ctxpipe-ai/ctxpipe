#!/bin/sh
echo "$0 $*" >> "$(dirname "$0")/../TRAP_RAN"
exit 1
