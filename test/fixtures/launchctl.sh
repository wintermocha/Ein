#!/bin/sh
set -eu

state="$HOME/launchctl-state"
label=com.wintermocha.ein.orchestrate
target="gui/$EIN_TEST_UID/$label"
case "$1" in
  bootstrap)
    [ "$2" = "gui/$EIN_TEST_UID" ]
    [ "$3" = "$HOME/Library/LaunchAgents/$label.plist" ]
    [ -s "$3" ]
    [ -z "${EIN_TEST_BOOTSTRAP_EXIT:-}" ] || exit "$EIN_TEST_BOOTSTRAP_EXIT"
    printf 'state = running\npid = 100\n' > "$state"
    ;;
  print)
    [ "$2" = "$target" ]
    [ -s "$state" ] || exit 113
    while IFS= read -r line; do printf '%s\n' "$line"; done < "$state"
    ;;
  kickstart)
    [ "$2" = "-k" ]
    [ "$3" = "$target" ]
    [ -s "$state" ] || exit 113
    printf 'state = running\npid = 101\n' > "$state"
    ;;
  bootout)
    [ "$2" = "$target" ]
    case "${EIN_TEST_BOOTOUT_EXIT:-}" in
      113) : > "$state"; exit 113 ;; # unloaded between print and bootout
      ?*) exit "$EIN_TEST_BOOTOUT_EXIT" ;;
    esac
    [ -s "$state" ]
    : > "$state"
    ;;
  *) exit 2 ;;
esac
