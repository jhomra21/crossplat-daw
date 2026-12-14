cd /Users/juan/.t3/worktrees/daw-browser-convex/t3-267d1cb2-3914d050eeb7eec6
R="bun /tmp/w9/run.ts --settle 30 --patch --seconds 30"
$R --dist /tmp/w9/dist-whole --name vm-whole-30 2>&1 | grep -v "^LOG\|^EXC"
$R --dist /tmp/w9/dist-paged --name vm-paged-30 2>&1 | grep -v "^LOG\|^EXC"
