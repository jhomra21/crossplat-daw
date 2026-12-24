# Growth with project size

Source `d1bc213ab`, production build, standard harness (`tools/performance/interactions/run.ts --pilot`), paused, Helium, 120 Hz, lid open, no sleep.
**One run per size, so treat every cell as exploratory.** Frame budget is 8.3 ms. Measured 2026-12-23.

| Tracks | 6 | 30 | 57 | 60 | 100 | 200 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Clips | 96 | 750 | 1,462 | 1,366 | 2,424 | 5,042 |
| MIDI notes | 340 | 15,844 | 15,366 | 23,224 | 33,775 | 75,169 |
| Devices | 27 | 108 | 206 | 243 | 392 | 681 |
| Automation points | 3,900 | 8,136 | 9,689 | 16,772 | 22,608 | 55,924 |
| **Scrub** fps / worst ms | 120 / 10 | 78 / 58 | 38 / 108 | 36 / 125 | 35 / 500 | 32 / 350 |
| **Drag along** | 106 / 25 | 37 / 117 | 22 / 167 | 15 / 233 | 6 / 509 | 3 / 1666 |
| **Drag across** | 111 / 42 | 83 / 133 | 69 / 200 | 59 / 258 | 34 / 500 | 5 / 1433 |
| **Scroll sideways** | 116 / 18 | 93 / 19 | 79 / 26 | 78 / 83 | 77 / 26 | 51 / 42 |
| **Scroll vertical** | 120 / 10 | 118 / 16 | 120 / 10 | 109 / 92 | 117 / 17 | 105 / 92 |
| **Zoom** | 120 / 10 | 115 / 18 | 111 / 25 | 119 / 17 | 104 / 25 | 86 / 27 |
| Import s | 2.1 | 2.5 | 2.8 | 3.8 | 4.4 | 6.8 |
| Open s | 0.2 | 1.4 | 3.0 | 3.9 | 8.1 | 28.3 |
| Memory, idle MB | 891 | 744 | 661 | 828 | 1007 | 1147 |
| Memory, after repeated use MB | 798 | 1029 | 963 | 1239 | 1157 | 1320 |
| JS heap, idle MB | 43 | 72 | 52 | 102 | 99 | 184 |
| 1-minute load average at run | 1.9 | 1.2 | 1.9 | 1.6 | 2.0 | 2.0 |
| Other processes, CPU % | 57 | 45 | 27 | 80 | 30 | 32 |

Memory is the browser process footprint. It does not rise steadily with size in single runs, so read only the large differences.

## Read this before comparing

- The warped-clip stretch render starts at the first pointer press and runs on the main thread (about 100 s at 57 tracks). These runs did not wait for it, so it lowers every fps figure from 30 tracks up. `hot-path-complexity-2026-12-23.md` has numbers taken after it finishes.
- 100 and 200 tracks were measured after pressing Play first (`pilot-play-pressed`). At 100 tracks the project opens with a modal error, "Not enough sample memory" (instruments already use 45 of 45 MB), and without that press the harness's scrub clicks the modal and fails.

## Playback

| Tracks | Result | First Play, time to result |
| --- | --- | --- |
| 6 | plays | 0.3 s |
| 30 | starts, then stops: "the audio engine ran into a problem" | 36 s to start |
| 57 | same | 93 s to start |
| 58 and up | refused: "The portable graph exceeds the node capacity." | 12 s at 58, 76 s at 60 |

200 tracks loads and accepts every paused interaction. It does not fail to load; it takes 28 s to open and drags at 3 to 5 fps.
