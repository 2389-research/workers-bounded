#!/usr/bin/env bash
# The static half of the resource doctrine (docs/WORKERS-MEMORY.md §7.3): find the
# unbounded primitives in the Workers' source and fail a line that carries no bound
# marker.
#
#   const body = await obj.arrayBuffer(); // memory-bounded: cap 8 MiB, checked at upload
#
# The marker is the point. It forces the cap to be named where the allocation happens,
# which is where a reviewer can check it — a comment in the README about a bound that is
# not in the code has already been wrong once (the 1102 that killed compaction).
#
# What counts as a hazard site, in <workers-dir>/*/src/*.js (tests are excluded: a fake
# bucket and a test fixture are allowed to hold everything):
#
#   arrayBuffer           `.arrayBuffer()` — reads a whole object body
#   text / json           `.text()`, `.json()` — same, plus a parse
#   listAll               the collect-the-whole-prefix idiom (doctrine §4)
#   d1.all                a D1 `.all()` whose own line does not carry a quoted `LIMIT`
#   stringify             a `JSON.stringify(` whose argument the line cannot weigh: a
#                         container literal that does not close here, carries a spread or
#                         a call, or any other argument that is not one value
#   mapset                `new Map(`/`new Set(` inside a function named *list*, *walk*,
#                         *scan*, *reconcile*, *retention* or *diff* — a whole-lake
#                         structure built by a sweep
#
# The target is an argument, not a path derived from this script's own location, because
# this script is published (`npx @2389-research/workers-bounded <dir>`) and has no repo of
# its own to sit beside. The glob inside the target is one level deep
# (`<dir>/*/src/*.js`). A nested source directory would be scanned as nothing at all,
# silently, so a scan that matches zero files is an error rather than a clean report: the
# one way to read a wrong depth as "no hazards".
#
# Modes:
#
#   --enforce   exit 1 when any hazard line is unmarked. This is the default and the
#               destination: a memory-bounded: marker is the only way a site passes.
#   --report    print every unmarked site, print the count, exit 0. A project runs this
#               while its hazard register still has open findings — a check that is red
#               from the day it lands teaches people to skip it. When the register is
#               cleared, the flip is one word in the caller's gate (--report → --enforce)
#               and nothing here changes.
#
# The scan is deliberately textual. It cannot see a bound that is real but unnamed, and
# it cannot see an unbounded path built out of individually-marked reads; the growth
# probes (§7.2) and the concurrency-recording fakes (§7.1) are what cover those. §7.3
# lists the idioms it is blind to by construction (hand-rolled accumulators, a
# `forEachPage` with no `maxPages`, a `JSON.stringify` of one named value).
set -euo pipefail

mode=enforce
target=

usage() {
	cat >&2 <<'EOF'
usage: check-memory-hazards.sh [--report|--enforce] <workers-dir>

  <workers-dir>  the project's Workers directory: the parent of <name>/src/, whose
                 <name>/src/*.js files are scanned
  --enforce      exit 1 if any hazard line has no "memory-bounded:" marker (default)
  --report       print the unmarked sites and the count, exit 0
EOF
}

# `while … shift` rather than `for arg in "$@"`: with `set -u`, bash 3.2 (macOS's
# /bin/bash) treats an empty "$@" as an unbound variable, so the no-argument default mode
# would die instead of scanning.
while [ "$#" -gt 0 ]; do
	case "$1" in
		--report) mode=report ;;
		--enforce) mode=enforce ;;
		-h | --help) usage; exit 0 ;;
		-*)
			echo "check-memory-hazards: unknown argument: $1" >&2
			usage
			exit 2
			;;
		*)
			if [ -n "$target" ]; then
				echo "check-memory-hazards: unknown argument: $1 (one workers directory, not two)" >&2
				usage
				exit 2
			fi
			target=$1
			;;
	esac
	shift
done

# The awk program: one file per invocation, so FNR is the line number. `fn` is the
# innermost ENCLOSING function name (a declaration, a const bound to a function or arrow,
# an object-literal method), so the mapset rule can ask what function a `new Map(` is in.
# A plain `const x = value` is not a function and does not change `fn`: the natural
# whole-lake allocation line is `const claims = new Map();` inside `diffLake`, and a rule
# that read that line's own variable name as the enclosing function would lose exactly
# the site it exists for.
read -r -d '' program <<'AWK' || true
# Returns the identifier that follows a prefix, for the pattern that matched.
function tail_name(text, prefix_re) {
	sub(prefix_re, "", text)
	sub(/[^A-Za-z0-9_$].*$/, "", text)
	return text
}

# container_shown_whole says whether an object/array literal opening this argument closes
# on this line with nothing in it the line cannot weigh. A `(` is a call: it returns a
# structure whose size this line does not name. A `...` is a spread of a whole object.
function container_shown_whole(arg,    depth, i, c, close_at) {
	depth = 0
	close_at = 0
	for (i = 1; i <= length(arg); i++) {
		c = substr(arg, i, 1)
		if (c == "(") return 0
		if (c == "{" || c == "[") depth += 1
		else if (c == "}" || c == "]") {
			depth -= 1
			if (depth == 0) {
				close_at = i
				break
			}
		}
	}
	if (close_at == 0) return 0
	return index(substr(arg, 1, close_at), "...") == 0
}

# call_argument returns the text of the call's argument from `text`, which begins just
# after the call's own `(`. Brackets nest like parens, so `f(x)` comes back whole and a
# template literal's later `${g(y)}` on the same line does not leak into it.
function call_argument(text,    depth, i, c) {
	depth = 0
	for (i = 1; i <= length(text); i++) {
		c = substr(text, i, 1)
		if (c == "(" || c == "{" || c == "[") depth += 1
		else if (c == ")" || c == "}" || c == "]") {
			if (depth == 0) return substr(text, 1, i - 1)
			depth -= 1
		}
	}
	return text
}

# stringify_unbounded says whether a JSON.stringify( on this line serializes something the
# line does not bound (hazard #8, §9: a whole bundle at 6x escape inflation). The
# heuristic, in the order it is applied to each call's argument:
#
#   - an object/array literal is fine only when it opens AND closes on this line, holds no
#     spread and no call — one small literal, every field visible;
#   - anything else is fine only when it is ONE value: no `(` (a call), no `...`.
#
# So `JSON.stringify(digest)` and `JSON.stringify({ diag: page.items.length })` pass, while
# `JSON.stringify({ uploader, frames: notificationFrames(framed) })` and a literal opened
# on this line and closed many lines later do not. A whole object named by one identifier
# (`JSON.stringify(manifest)`) also passes: the scan cannot weigh a name, and §7.3 says so.
function stringify_unbounded(line,    rest, at, arg, first) {
	rest = line
	while ((at = index(rest, "JSON.stringify(")) > 0) {
		arg = call_argument(substr(rest, at + 15))
		sub(/^[ \t]+/, "", arg)
		first = substr(arg, 1, 1)
		if (first == "{" || first == "[") {
			if (!container_shown_whole(arg)) return 1
		} else if (index(arg, "(") > 0 || index(arg, "...") > 0) {
			return 1
		}
		rest = substr(rest, at + 15)
	}
	return 0
}

# sql_has_limit says whether this line carries a `LIMIT` inside a SQL string — double,
# single or backtick quoted — so the statement names its own row bound. A variable that
# happens to be called `limit` is not a bound: the statement's own text has to say so.
function sql_has_limit(text,    quoted) {
	while (match(text, /"[^"]*"|'[^']*'|`[^`]*`/)) {
		quoted = substr(text, RSTART, RLENGTH)
		if (quoted ~ /(^|[^A-Za-z0-9_])LIMIT([^A-Za-z0-9_]|$)/) return 1
		text = substr(text, RSTART + RLENGTH)
	}
	return 0
}

{
	line = $0
	trimmed = line
	sub(/^[ \t]+/, "", trimmed)

	if (trimmed ~ /^(\/\/|\/\*|\*)/) next                 # a comment cannot allocate
	if (trimmed ~ /^(import|export .* from) /) next        # naming the idiom is not doing it
	if (line ~ /memory-bounded:/) next                    # the marker is the pass

	# The hit checks run BEFORE `fn` is updated, so a line that both allocates and names a
	# variable is judged by the function it sits in, not by its own left-hand side.
	if (line ~ /\.arrayBuffer\(\)/) hit("arrayBuffer")
	if (line ~ /\.text\(\)/) hit("text")
	if (line ~ /\.json\(\)/) hit("json")
	if (line ~ /(^|[^A-Za-z0-9_$.])listAll([^A-Za-z0-9_$]|$)/) hit("listAll")
	if (line ~ /\.all\(\)/ && !sql_has_limit(line)) hit("d1.all")
	if (stringify_unbounded(line)) hit("stringify")
	if (line ~ /new (Map|Set)\(/ && fn ~ /(list|walk|scan|reconcile|retention|diff)/) hit("mapset")

	if (line ~ /^(export +)?(async +)?function +[A-Za-z0-9_$]+ *\(/) {
		fn = tail_name(line, "^.*function +")
	} else if (line ~ /^(export +)?(const|let) +[A-Za-z0-9_$]+ *= *(async +)?(\(|function)/) {
		fn = tail_name(line, "^ *(export +)?(const|let) +")
	} else if (line ~ /^ *(async +)?[a-z][A-Za-z0-9_$]* *\([^)]*\) *\{/) {
		# A method definition, as opposed to `if (x) {` — keywords are not functions.
		candidate = tail_name(trimmed, "^(async +)?")
		if (candidate !~ /^(if|for|while|switch|catch|return|do|else|with|function)$/) fn = candidate
	}
}

function hit(rule) {
	printf "%s:%d: unmarked %s: %s\n", FILENAME, FNR, rule, trimmed
}
AWK

sites=$(mktemp)
trap 'rm -f "$sites"' EXIT

# Both refusals happen before a file is read: a scan of a path that does not exist, or of a
# layout with no sources under it, would otherwise print "0 files, every hazard site
# carries a bound" and exit 0 — a green answer from a scan that never ran.
if [ -z "$target" ]; then
	echo "check-memory-hazards: no workers directory given; nothing would be scanned" >&2
	usage
	exit 2
fi
if [ ! -d "$target" ]; then
	echo "check-memory-hazards: $target is not a directory" >&2
	exit 2
fi

scanned=0
for file in "$target"/*/src/*.js; do
	[ -f "$file" ] || continue
	case "$file" in *.test.js) continue ;; esac
	scanned=$((scanned + 1))
	awk "$program" "$file" >>"$sites"
done

if [ "$scanned" -eq 0 ]; then
	echo "check-memory-hazards: no sources matched $target/*/src/*.js" >&2
	echo "check-memory-hazards: pass the directory whose <name>/src/ holds the Worker sources" >&2
	exit 2
fi

hits=0
if [ -s "$sites" ]; then
	hits=$(wc -l <"$sites" | tr -d ' ')
	cat "$sites"
fi

case "$mode" in
	report)
		echo "check-memory-hazards: $hits unmarked hazard lines in $scanned files (report mode: not enforced)"
		echo "check-memory-hazards: enforce flips on when the project's hazard register is clear — see the caller's gate"
		exit 0
		;;
	enforce)
		if [ "$hits" -gt 0 ]; then
			echo "check-memory-hazards: $hits unmarked hazard lines in $scanned files" >&2
			echo 'check-memory-hazards: name the cap on the line: // memory-bounded: cap N, why it is safe' >&2
			exit 1
		fi
		echo "check-memory-hazards: $scanned files, every hazard site carries a bound"
		exit 0
		;;
esac
