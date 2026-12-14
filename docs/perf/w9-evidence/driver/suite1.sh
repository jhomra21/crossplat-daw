cd /Users/juan/.t3/worktrees/daw-browser-convex/t3-267d1cb2-3914d050eeb7eec6
R="bun /tmp/w9/run.ts --settle 30 --seconds 60"
$R --name base-30 --patch --scan 2>&1 | grep -v "^LOG\|^EXC"
$R --name ctl-paused-30 --patch --no-play 2>&1 | grep -v "^LOG\|^EXC"
$R --name follow-off-30 --patch --before-js @/tmp/w9/follow-off.js 2>&1 | grep -v "^LOG\|^EXC"
$R --name scroll-away-30 --patch --before-js @/tmp/w9/scroll-away.js 2>&1 | grep -v "^LOG\|^EXC"
$R --name base-devices --patch --fixture devices 2>&1 | grep -v "^LOG\|^EXC"
