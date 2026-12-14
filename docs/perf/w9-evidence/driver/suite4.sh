cd /Users/juan/.t3/worktrees/daw-browser-convex/t3-267d1cb2-3914d050eeb7eec6
R="bun /tmp/w9/run.ts --settle 30 --patch --dist /tmp/w9/dist-whole"
$R --seconds 80 --pause-at 40 --name pause-whole-30 2>&1 | grep -v "^LOG\|^EXC"
$R --seconds 80 --pause-at 40 --before-js @/tmp/w9/follow-off.js --name pause-whole-off-30 2>&1 | grep -v "^LOG\|^EXC"
$R --seconds 60 --empty --name empty-play 2>&1 | grep -v "^LOG\|^EXC"
