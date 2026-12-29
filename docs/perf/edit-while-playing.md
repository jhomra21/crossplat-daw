# Edit while playing at 30 tracks

Status: open. The cause is not proven and nothing is fixed yet.

## Symptom

One browser run of ladder-030. A clip dragged at playhead 266 s was refused nine times (the first attempt and eight
resubmits), and playback stopped at 280.85 s. The same drag at 21 s was refused once and then adopted. Audio load was about 0.75.

## Read in the code, not measured

- `adoptLive` drops the reason at every refusal, so the log cannot name the check that failed.
- The worklet holds 128 pages and 64 preparations. An adoption must fit its sources beside those still held. Shrinking the
  window does not help when the sources sounding at the seam already exceed what is left. This is the leading candidate only.
- The seam lead is capped at 0.25 s. A publish that arrives after the seam is refused as late. This is the second candidate.
- When the resubmits run out, `settleAdoption` calls `reportFault`, and the handler in `useTimelinePlayback` stops the
  transport. The comments in `adoptLive` say the old graph keeps playing.
- `adoptLive`, `settleAdoption`, `useTimelinePlayback.ts` and `portable-paged-sources.ts` are the same on origin/master
  (f1412521c) as on d4ffdea9a, so master has the same refusal and stop paths. Not reproduced there.

## Next

Run the instrumented build, which logs the reason, the seam lead and the pages and preparations held at every attempt.
