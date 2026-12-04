#!/usr/bin/env bash
# Publish a box package so cafes can update with ops/windows/update-box.ps1.
#
# Two steps because of our two networks: GitHub is reachable over Starlink, the prod
# server over LTE (see the "dual network" note in the team docs).
#
#   scripts/box-release/publish.sh fetch [tag]      # Starlink: download the newest box-* release (CI, main)
#   scripts/box-release/publish.sh upload [version] # LTE: put it on the server, latest.json last
#   scripts/box-release/publish.sh status           # what the server offers now
#
# Publishing = every cafe that presses "update" gets it, so it goes together with a prod
# deploy and only with Rasul's go-ahead (docs/RELEASES.md).
set -euo pipefail

REPO="TAP-Software-Organization/tap_cafe_pos_local_backend"
WORKFLOW="box-package.yml"
LOCAL="${BOX_RELEASES_DIR:-$HOME/.zakazet-box-releases}"
SSH_HOST="${SSH_HOST:-ubuntu@216.250.11.254}"
SSH_PORT="${SSH_PORT:-2222}"
REMOTE_DIR="/opt/tapmenu/media/box-releases"          # served as https://api.zakazet.com/media/box-releases/
PUBLIC_URL="https://api.zakazet.com/media/box-releases"
KEEP=5

die() { echo "error: $*" >&2; exit 1; }
json() { python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$1" "$2"; }

cmd="${1:-}"; shift || true
case "$cmd" in
  fetch)
    # CI keeps each package of main as a GitHub release "box-<version>" (prerelease)
    tag="${1:-}"
    if [[ -z "$tag" ]]; then
      tag=$(gh release list -R "$REPO" -L 30 --json tagName,createdAt \
            -q '[.[] | select(.tagName | startswith("box-"))] | sort_by(.createdAt) | last | .tagName')
      [[ -n "$tag" && "$tag" != "null" ]] || die "no box-* release yet (merge into main, wait for '$WORKFLOW')"
    fi
    tmp=$(mktemp -d)
    gh release download "$tag" -R "$REPO" -D "$tmp"
    ver=$(json "$tmp/latest.json" version)
    file=$(json "$tmp/latest.json" file)
    want=$(json "$tmp/latest.json" sha256)
    got=$(shasum -a 256 "$tmp/$file" | cut -d' ' -f1)
    [[ "$got" == "$want" ]] || die "checksum mismatch for $file"
    mkdir -p "$LOCAL/$ver"; mv "$tmp/latest.json" "$tmp/$file" "$LOCAL/$ver/"; rm -rf "$tmp"
    echo "fetched $ver ($tag) into $LOCAL/$ver"
    echo "next, on LTE:  $0 upload $ver"
    ;;

  upload)
    ver="${1:-$(ls -t "$LOCAL" 2>/dev/null | head -1)}"
    [[ -n "$ver" && -f "$LOCAL/$ver/latest.json" ]] || die "nothing fetched for '${ver:-?}' in $LOCAL"
    file=$(json "$LOCAL/$ver/latest.json" file)
    want=$(json "$LOCAL/$ver/latest.json" sha256)
    ssh -p "$SSH_PORT" "$SSH_HOST" "mkdir -p $REMOTE_DIR"
    # the zip first under a temp name, the manifest last: a box never sees a manifest without its file
    scp -P "$SSH_PORT" "$LOCAL/$ver/$file" "$SSH_HOST:$REMOTE_DIR/$file.part"
    ssh -p "$SSH_PORT" "$SSH_HOST" "set -e; cd $REMOTE_DIR
      test \"\$(sha256sum $file.part | cut -d' ' -f1)\" = $want || { echo 'checksum mismatch on the server'; exit 1; }
      # nginx reads the file as another user: a file that arrived as owner-only
      # (a browser download is saved 0600, scp keeps that) answers 403, and the
      # box's update says \"access denied\". So the server copy is always 0644.
      chmod 644 $file.part; mv $file.part $file"
    scp -P "$SSH_PORT" "$LOCAL/$ver/latest.json" "$SSH_HOST:$REMOTE_DIR/latest.json.part"
    ssh -p "$SSH_PORT" "$SSH_HOST" "set -e; cd $REMOTE_DIR; chmod 644 latest.json.part; mv latest.json.part latest.json
      ls -t zakazet-box-*.zip | tail -n +$((KEEP + 1)) | xargs -r rm -f
      ls -lh"
    echo "--- public check"
    curl -fsS "$PUBLIC_URL/latest.json?t=$(date +%s)"; echo
    curl -fsSI "$PUBLIC_URL/$file" | grep -iE '^(HTTP|content-length)'
    echo "published $ver - cafes get it with 'Zakazet - update box'"
    ;;

  status)
    curl -fsS "$PUBLIC_URL/latest.json?t=$(date +%s)" || echo "nothing published yet"
    echo
    ;;

  *)
    sed -n '2,15p' "$0"; exit 1 ;;
esac
