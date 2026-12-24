import { vi } from "vitest";

import { track } from "./testTracks";

// audios holds the elements the player made; a test empties it first.
export const audios: AudioFixture[] = [];

// AudioFixture stands in for the browser's audio element.
export class AudioFixture extends EventTarget {
  paused = true;
  duration = 200;
  private url = "";
  currentTime = 0;
  buffered = { length: 0 };
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
  });
  pause = () => {
    if (!this.paused) {
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
  };
  load = () => undefined;
  get src() {
    return this.url;
  }
  set src(value: string) {
    this.url = value;
    this.currentTime = 0;
  }
  getAttribute = (key: string) => (key === "src" ? this.url || null : null);
  removeAttribute = (key: string) => {
    if (key === "src") this.src = "";
  };
  constructor() {
    super();
    audios.push(this);
  }
}

// playerOptions are for a player of one song, saved under playerKey.
export const playerKey = "fixture.player";
export const playerOptions = (transcode = false) => ({
  storageKey: playerKey,
  tracks: new Map([["song", track("song", { durationMs: 200_000, transcode })]]),
  ready: true,
  onPlayed: vi.fn(),
  onError: vi.fn(),
});
