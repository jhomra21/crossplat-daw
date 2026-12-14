cd /Users/juan/.t3/worktrees/daw-browser-convex/t3-267d1cb2-3914d050eeb7eec6
R="bun /tmp/w9/run.ts --settle 30 --seconds 60 --patch"
F='grep -v ^LOG\|^EXC'
for i in 1 2; do $R --dist /tmp/w9/dist-paged --name paged-30-r$i 2>&1 | grep -v "^LOG\|^EXC"; done
$R --dist /tmp/w9/dist-paged --name paged-off-30 --before-js @/tmp/w9/follow-off.js 2>&1 | grep -v "^LOG\|^EXC"
$R --dist /tmp/w9/dist-whole --name whole-off-30 --before-js @/tmp/w9/follow-off.js 2>&1 | grep -v "^LOG\|^EXC"
bun /tmp/w9/run.ts --settle 5 --seconds 40 --patch --scan --dist /tmp/w9/dist-whole --name scan-whole-30 2>&1 | grep -v "^LOG\|^EXC"
bun /tmp/w9/run.ts --settle 5 --seconds 40 --patch --scan --dist /tmp/w9/dist-paged --name scan-paged-30 2>&1 | grep -v "^LOG\|^EXC"
