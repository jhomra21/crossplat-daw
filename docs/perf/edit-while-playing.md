# Edit while playing at 30 tracks

Status: a refused edit no longer stops the music. Why the edit is refused at 30 tracks is not proven, and not fixed.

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

The estimate points at the time after the seam is chosen. The old window is shorter than the 5 s lead, so `adoptLive`
starts at the full 30 s horizon and halves it: 30, 15, 7.5 and 3.75 s are compiled and fail on pages or events before 1.875 s
fits. All of it, and the page reads, happens on the main thread after the seam is chosen, and the seam is at most 0.25 s
ahead. A replay with 13 files in the fake session showed those four wasted windows on every attempt. Whether they cost
more than the lead in the browser is what the instrumented run has to show.

## Not verified

- No browser run of this change. No performance measurement.
- The cause of the refusal, and the ignored second drag at 57 tracks.
- An edit the session cannot carry at all ("unsupported") still shows no message. The old content now plays on there too.
