#!/bin/sh
# Copy the preview's screenshots the docs and the plugin's gallery use into docs/screenshots/, and only those.
# Refuses unless preview/out/ holds a finished full run of the current source: run npm run preview first.
set -eu
cd "$(dirname "$0")"
names="desktop-dark-doing desktop-dark-doing-sheet desktop-dark-doing-wrap-sheet desktop-dark-waiting desktop-dark-next-up desktop-dark-history desktop-dark-history-filter phone-dark-doing phone-dark-history phone-light-next-up"
# shellcheck disable=SC2086
node fingerprint.mjs check $names
rm -rf ../docs/screenshots && mkdir -p ../docs/screenshots
for name in $names; do
  cp "out/$name.png" "../docs/screenshots/$name.png"
done
ls -1 ../docs/screenshots
