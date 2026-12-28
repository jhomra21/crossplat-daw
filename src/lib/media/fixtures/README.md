# Import fixtures

One second of silence with a four-sample click at 0.5 s, generated with ffmpeg (`click(sr)` is
`aevalsrc='if(between(n,sr/2,sr/2+3),0.9,0)|if(between(n,sr/2,sr/2+3),0.9,0)':s=sr:d=1`):

- `mp3-cbr-44k.mp3`: `-c:a libmp3lame -b:a 128k` (Info/LAME tag)
- `mp3-vbr-48k.mp3`: 48 kHz, `-c:a libmp3lame -q:a 2` (Xing/LAME tag)
- `mp3-no-xing.mp3`: `-c:a libmp3lame -b:a 128k -write_xing 0` (no tag)
- `flac-44k.flac`: `-c:a flac`
- `ogg-vorbis-44k.ogg`: `-c:a vorbis -strict -2`
- `ogg-opus-48k.ogg`: 48 kHz, `-c:a libopus`

`tone-440-1s.mp3` and `tone-440-1s.flac` are one second of a full-scale-ish 440 Hz sine, so an imported clip's waveform fills the clip body
(`sine=frequency=440:duration=1:sample_rate=44100,volume=6`, mono; `-c:a libmp3lame -b:a 64k` and `-c:a flac`).
