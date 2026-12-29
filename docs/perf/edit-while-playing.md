# Edit while playing at 30 tracks

Status: a refused edit no longer stops the music, and the two causes found for the refusals at 30 tracks are fixed.

## Symptom

One browser run of ladder-030. A clip dragged at playhead 266 s was refused nine times (the first attempt and eight
resubmits), and playback stopped at 280.85 s. The same drag at 21 s was refused once and then adopted. Audio load was about 0.75.

## Why playback stopped (proven in tests)

1. When the resubmits ran out, `settleAdoption` reported its notice as an engine fault, and the hook stopped the transport.
   The session itself was still playing.
2. Before that, the music had no more schedule. `refresh` compiled the edited project, saw a graph the session does not play,
   and extended nothing. A window is short at 30 tracks (see the estimate), so the sources run out long before the
   resubmits do. The browser run did not record the output level, so the silence there is an inference.

## Fix

- The notice carries `retainPlayback: true`, as the native path's notices do. The hook shows it and stops nothing.
- `playback.adoptionRefusal` holds the reason of the last refusal until the session plays the project again. While it is
  set, a refresh and the start of a take continue from the snapshot the session holds, as a locate does.
- A refresh first takes back the pages a refused attempt kept for its resubmit. They were pinned but in no plan: with 30
  clips on one to four files the refresh of the old content faulted and stopped playback. The resubmit keeps its Stretch
  renders and registered assets and prepares its sources again.
- The final log line ends with `Last refusal: <reason>`. Resubmits log what they did before.

Which `reportFault` callers end the session: a session fault, a failed locate, a failed pause (all tear the session down) and a
failed start (there is none). A failed refresh goes through the host's Pause. Only the exhausted edit leaves it playing.

The text is "Your last edit is not playing yet. Press Stop, then Play to hear it." Tests cover Stop then Play and the next
edit. By reading, a locate and the end of a take also submit the edit again.

## Estimate for the refusal at 265 s (planner arithmetic, not measured)

13 audio clips sound at 265 s, 7 at 21 s. The tables hold 128 pages and 64 prepared ranges.

| | 265.5 s | 20.9 s |
| --- | --- | --- |
| Pages for a window of 1 s / 2 s / 4 s / 30 s | 48 / 86 / 162 / 815 | 24 / 40 / 79 / 559 |
| Longest window that leaves room for the next | 1.33 s | 3.03 s |
| Held sources plus an edited window of up to 2 s | 59 to 115 pages, 28 to 32 ranges | 59 to 84 pages, 14 to 16 ranges |

So the tables have room for the edit once its window is short: capacity alone does not explain the refusal.

## Cause 1: a window of negative length (measured, and replayed in a test)

The second instrumented run failed with "Portable frame schedule has invalid identity or event ordering", before a seam was
chosen. The bad event was a volume or device ramp that ended before it started.

`adoptLive` compiled its first schedule, of which it uses only the graph, over what was left of the old window. An edit
stops the refresh from extending that window. In a dense passage it is about 0.5 to 1 s long, so it could end before the
adoption compiled, and every resubmit stood further past its end. The graph does not depend on the window, so it is now
compiled over the shortest window there is.

The refresh could reach the same fault once its search started from the playing window (below): a report more than twice the
window past its end made the length negative. It now adds only a rest that is still ahead.

## Cause 2: the slow work came after the seam was chosen (measured)

In the first instrumented run the window search and page reads took 104 ms, and the seam led by 80 ms. The order is now:

1. Prepare the graph and register its assets.
2. From the current position, find a window that fits and prepare its pages.
3. Choose the seam, compile once there, install and publish.

The lead is not longer. What has to stay true:

- The reconcile, the source offsets, the loop shift and the recording check use the real seam frame.
- The graph compiled at the seam equals the one prepared in step 1.
- Ranges prepared in step 2 serve the sources at the seam, which start later in the same ranges. One frame of slack covers
  the rounding of resampled sources.
- If preparing took more than half the window, the attempt is refused and resubmitted.

## The window search

A refresh and an adoption both tried 30 s first and halved it until it fit. Both now start at twice the window that plays, up
to the horizon, so the window grows again after a dense section. A start or a seek sets the range it plays.

Each compile also parsed the notes of every MIDI clip of the project: about 17 of its 20 ms. Clips outside the window are now
skipped before that.

Median / maximum in ms, with the real controller and compile code and a fake worklet, in bun. Stretch clips play as plain audio
and nothing is read from IndexedDB, so these are not browser times.

| | Before | MIDI skipped | And the new search |
| --- | --- | --- | --- |
| Refresh from 10 s | 136.7 / 176.5 | 28.3 / 36.2 | 17.6 / 31.7 |
| Refresh from 100 s | 181.5 / 201.8 | 43.8 / 47.5 | 14.4 / 17.8 |
| Refresh from 255 s | 205.5 / 243.6 | 53.1 / 60.9 | 14.4 / 19.3 |
| Edit from 10 s | 141.8 / 145.3 | 32.2 / 36.3 | 23.0 / 25.3 |
| Edit from 100 s | 191.4 / 375.2 | 51.5 / 98.2 | 21.1 / 37.0 |
| Edit from 255 s | 224.9 / 421.9 | 65.0 / 111.7 | 23.1 / 34.6 |

The largest part left is `compileSnapshot`, about 9 ms.

## Browser runs of the original steps

Commit `526692ed8` (cause 1 fixed, cause 2 not yet) passed. The drag at 266.0 s was resubmitted once and playback went on to
291.9 s, where the run ended. The drag at 20.9 s was not refused, and playback went on to 46.9 s.

Commit `c33abdca4` (both causes fixed, the cheaper window search), merged with `perf-leak-and-effects` (`ce4c71f9b`), one run:

| Drag at | Refusals logged | Playback after it | Audio load before / highest |
| --- | --- | --- | --- |
| 265.9 s, played from the start | none | to 292.0 s, end of the pass | 0.79 / 0.94 |
| 20.9 s | none | to 46.9 s, end of the pass | 0.63 / 0.80 |
| 254.6 s, after a seek to 250 s | none | to 280.6 s, end of the pass | 0.78 / 0.87 |

The audio clock ran at real speed, with no underrun after the first second of play. The console was empty. An edit that is
"unsupported" logs nothing, so this shows that nothing was refused and retried, not directly that the moved clip was heard.

The final code (`458f95ef1`), merged with `perf-leak-and-effects` (`cffd6b659`) and `perf-scrub` (`7287903be`), one run of the
same steps:

| Drag at | Refusals logged | Playback after it | Audio load before / highest |
| --- | --- | --- | --- |
| 265.7 s, played from the start | none | to 291.7 s, end of the pass | 0.70 / 0.93 |
| 20.8 s | none | to 46.6 s, end of the pass | 0.62 / 0.71 |
| 254.6 s, after a seek to 250 s | none | to 280.7 s, end of the pass | 0.75 / 0.85 |

The console was empty, the audio clock ran at real speed, and the underrun count did not rise during or after the drags.

## Not verified or still open

- No performance comparison in the browser against the base commit.
- 30 sounding paged clips with two windows held need 90 prepared ranges of 64. An edit made before the seam of the one
  before it has passed is refused and tried again.
- The ignored second drag at 57 tracks was not looked at again.
- Callers that arrive while an adoption waits share its result, and each counts its own resubmits. One attempt can be logged
  twice. This comes from reading the code and the log; it is not reproduced.
- An edit the session cannot carry at all ("unsupported") still shows no message. The old content plays on there too.

Found by reading in the last review, not reproduced, and left as they are:

- An edit while paused can be refused when 32 paged clips sound and less than about a quarter of a second is left before the
  loop ends: the search halves past the shortest window without trying it. The edit stays in the project, and Play submits it
  again.
- A take started while an edit changes the loop is refused by the portable recorder, and the hook then records through the
  AudioWorklet recorder. A take over paged clips with the loop already on goes the same way, before this branch too.
- `preparePagedSources` returns early when no paged asset is left, without releasing the ranges kept from a refused attempt.
  They stay pinned until the session ends.
- The page count checked before preparing leaves out pages that only a reused range pins, so a page can still be refused
  after the check passed. The attempt then fails and is resubmitted.
