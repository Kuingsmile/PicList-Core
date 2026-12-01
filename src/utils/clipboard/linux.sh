#!/bin/sh
session=$XDG_SESSION_TYPE
if [ -z "$session" ]; then
  if [ -n "$WAYLAND_DISPLAY" ]; then session=wayland
  elif [ -n "$DISPLAY" ]; then session=x11
  fi
fi

# Only publish a generated path after the clipboard owner has finished sending data.
save_image() {
  output=$1
  shift
  if "$@" >"$output" 2>/dev/null && [ -s "$output" ]; then
    printf '%s\n' "$output"
    return 0
  fi
  rm -f -- "$output"
  return 1
}

case "$session" in
  x11)
    command -v xclip >/dev/null 2>&1 || { echo 'no xclip'; exit 1; }
    if uris=$(xclip -selection clipboard -target text/uri-list -o 2>/dev/null) && [ -n "$uris" ]; then
      printf 'uri-list\n%s\n' "$uris"
      exit 0
    fi
    clipboard_text=$(xclip -selection clipboard -o 2>/dev/null) || clipboard_text=
    case "$clipboard_text" in
      file://*) printf 'uri-list\n%s\n' "$clipboard_text"; exit 0 ;;
    esac
    save_image "$1" xclip -selection clipboard -target image/png -o && exit 0
    ;;
  wayland)
    command -v wl-paste >/dev/null 2>&1 || { echo 'no wl-clipboard'; exit 1; }
    types=$(wl-paste --list-types 2>/dev/null) || types=
    for format in png:png jpeg:jpg webp:webp bmp:bmp svg+xml:svg gif:gif tiff:tiff avif:avif; do
      mime="image/${format%:*}"
      if printf '%s\n' "$types" | grep -Fxq "$mime"; then
        save_image "${1%.png}.${format#*:}" wl-paste --no-newline --type "$mime" && exit 0
      fi
    done
    if printf '%s\n' "$types" | grep -Fxq 'text/uri-list'; then
      if uris=$(wl-paste --no-newline --type text/uri-list) && [ -n "$uris" ]; then
        printf 'uri-list\n%s\n' "$uris"
        exit 0
      fi
    fi
    clipboard_text=$(wl-paste --no-newline --type text 2>/dev/null) || clipboard_text=
    ;;
  *)
    echo 'unsupported clipboard session'
    exit 1
    ;;
esac

if [ -n "$clipboard_text" ]; then
  printf 'text\n%s\n' "$clipboard_text"
else
  echo 'no image'
fi
