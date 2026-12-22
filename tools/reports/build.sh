#!/bin/sh
# Builds the PDF reports from reports/content/<web|dpc>/lab<N>.md.
# Only Docker is needed: Pandoc and Typst come from one image, diagrams are drawn by mermaid-cli.
#
#   tools/reports/build.sh            every report that has content
#   tools/reports/build.sh web-1      one report
#   PNG=1 tools/reports/build.sh ...  also render the pages to reports/out/.build/png
set -eu

cd "$(dirname "$0")/../.."
TYPST_IMAGE=pandoc/typst:3.8
MERMAID_IMAGE=minlag/mermaid-cli:11.12.0
BUILD=reports/out/.build

run() { docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work "$@"; }

surname=$(sed -n '/^students:/{n;s/^ *- *\([^ ]*\).*/\1/p;}' reports/meta.yaml)
[ -n "$surname" ] || { echo "no students in reports/meta.yaml" >&2; exit 1; }

# Every mermaid block of the documentation that follows "<!-- diagram: name -->".
rm -rf "$BUILD/diagrams"
mkdir -p "$BUILD/diagrams"
# shellcheck disable=SC2046  # documentation paths have no spaces
awk -v dir="$BUILD/diagrams" '
  /^<!-- diagram: [a-z0-9-]+ -->$/ { name = $3; next }
  name != "" && /^```mermaid$/     { file = dir "/" name ".mmd"; inside = 1; next }
  inside && /^```$/                { close(file); inside = 0; name = ""; next }
  inside                           { print > file }
' README.md $(find docs -name '*.md' | sort)
for source in "$BUILD"/diagrams/*.mmd; do
  [ -e "$source" ] || break
  run -e HOME=/tmp "$MERMAID_IMAGE" -q -c tools/reports/mermaid.json -i "$source" -o "${source%.mmd}.png" -s 3 -b white
done

if [ $# -gt 0 ]; then
  labs="$*"
else
  labs=$(ls reports/content/*/lab*.md | sed 's|reports/content/\([a-z]*\)/lab\([0-9]*\)\.md|\1-\2|')
fi

for lab in $labs; do
  course=${lab%-*}
  number=${lab#*-}
  content="reports/content/$course/lab$number.md"
  [ -f "$content" ] || { echo "no $content" >&2; exit 1; }
  out="reports/out/$surname/$course/ЛР${number}_$surname.pdf"
  mkdir -p "$(dirname "$out")"
  # the report is built from HEAD (its diagrams and commands belong to it); the numbers in the
  # text describe the project as of the commit that last changed the text
  commit=$(git rev-parse --short HEAD)
  measured=$(git log -1 --format=%h -- "$content")
  [ -n "$measured" ] || measured=$commit
  run "$TYPST_IMAGE" "$content" --from markdown+raw_attribute --to typst \
    --metadata-file reports/meta.yaml --variable commit="$commit" --variable measured="$measured" --variable report-id="$lab" \
    --template reports/template.typ --output "$BUILD/$lab.typ"
  run --entrypoint typst "$TYPST_IMAGE" compile --root . --ignore-system-fonts \
    --font-path reports/fonts "$BUILD/$lab.typ" "$out"
  if [ "${PNG:-}" = 1 ]; then
    mkdir -p "$BUILD/png"
    rm -f "$BUILD/png/$lab"-*.png
    run --entrypoint typst "$TYPST_IMAGE" compile --root . --ignore-system-fonts \
      --font-path reports/fonts --format png --ppi 60 "$BUILD/$lab.typ" "$BUILD/png/$lab-{0p}.png"
  fi
  echo "built  $out"
done
