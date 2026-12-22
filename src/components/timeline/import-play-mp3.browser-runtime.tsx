import { importThenPlay } from '~/components/timeline/import-play-rig'
import tone from './fixtures/tone8.mp3?inline'

fetch(tone)
  .then((response) => response.arrayBuffer())
  .then((bytes) => importThenPlay(new File([bytes], 'tone8.mp3', { type: 'audio/mpeg' })))
  .catch((error) => { Object.assign(window, { __browserFixtureError: String(error instanceof Error ? error.stack : error) }) })
