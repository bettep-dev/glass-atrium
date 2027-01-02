#!/usr/bin/env bash
# doc-ids.sh — get_doc_ids, the one reader of the monitor documents a text names.
# The one spelling that counts is clauded-docs/<number>, wherever it stands; a text that names a document any other way
# names none.
# Bash 3.2+ (macOS stock).

# get_doc_ids <text> — prints the document numbers, digits alone, one a line, in the order named, each once.
# A text that names none prints nothing. Always status 0.
get_doc_ids() {
  printf '%s\n' "${1}" | grep -oE 'clauded-docs/[0-9]+' | sed 's|.*/||' | awk '!seen[$0]++' || true
}
