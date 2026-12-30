import { act } from "@testing-library/react";
import { vi } from "vitest";

// audios holds the elements the player made; a test empties it first.
export const audios: AudioFixture[] = [];

// AudioFixture stands in for the browser's audio element.
export class AudioFixture extends EventTarget {
  paused = true;
  duration = 200;
  volume = 1;
  muted = false;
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
  // fire reports what the browser would, such as "playing" or "error".
  fire = (event: string) =>
    act(() => {
      this.dispatchEvent(new Event(event));
    });
  // playTo is the clock reaching seconds.
  playTo = (seconds: number) => {
    this.currentTime = seconds;
    this.fire("timeupdate");
  };
  constructor() {
    super();
    audios.push(this);
  }
}
