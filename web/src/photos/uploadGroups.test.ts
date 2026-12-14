import { describe, expect, it } from "vitest";

import { groupPhotoUploads } from "./uploadGroups";

const file = (name: string) => new File(["data"], name);
describe("Live Photo selection", () => {
  it("groups a matching movie first or last into one asset", () => {
    const photo = file("IMG_1.HEIC"),
      movie = file("img_1.MOV");
    expect(groupPhotoUploads([movie, photo])).toEqual([{ file: photo, motion: movie }]);
  });
  it("keeps Android single files and still photos independent", () => {
    expect(groupPhotoUploads([file("android.jpg"), file("still.png")])).toHaveLength(2);
  });
  it("sends a movie on its own as a video, which may complete a still uploaded earlier", () => {
    const movie = file("a.mov"),
      photo = file("b.jpg");
    expect(groupPhotoUploads([movie, photo])).toEqual([{ file: photo }, { file: movie, video: true }]);
  });
  it("keeps other videos apart from photos of the same name", () => {
    const clip = file("IMG_2.MP4"),
      photo = file("IMG_2.JPG"),
      typed = new File(["data"], "clip", { type: "video/webm" });
    expect(groupPhotoUploads([clip, photo, typed])).toEqual([
      { file: photo },
      { file: clip, video: true },
      { file: typed, video: true },
    ]);
  });
  it("rejects ambiguous basenames without losing a file", () => {
    const groups = groupPhotoUploads([file("a.jpg"), file("a.heic"), file("a.mov")]);
    expect(groups).toHaveLength(3);
    expect(groups.every((group) => group.error)).toBe(true);
  });
  it("keeps input order within the still and video groups for mixed pairs and collisions", () => {
    const independent = file("other.mp4");
    const pair = file("a.heic");
    const pairedMovie = file("A.MOV");
    const ordinary = file("ordinary.png");
    const first = file("b.jpg");
    const second = file("b.heif");
    const firstMovie = file("B.mov");
    const secondMovie = file("b.MOV");
    const groups = groupPhotoUploads([
      independent,
      firstMovie,
      pair,
      first,
      pairedMovie,
      ordinary,
      secondMovie,
      second,
    ]);
    expect(groups.map(({ file }) => file)).toEqual([
      pair,
      first,
      ordinary,
      second,
      independent,
      firstMovie,
      secondMovie,
    ]);
    expect(groups.filter(({ error }) => error).map(({ file }) => file)).toEqual([
      first,
      second,
      firstMovie,
      secondMovie,
    ]);
    expect(groups[0].motion).toBe(pairedMovie);
    expect(groups[4].video).toBe(true);
  });

  it("does not let a MIME-classified video make a matching MOV look unambiguous", () => {
    const typedVideo = new File(["data"], "a.heic", { type: "video/not-a-photo" });
    const photo = file("a.jpg");
    const movie = file("a.mov");
    const groups = groupPhotoUploads([movie, photo, typedVideo]);
    expect(groups.map(({ file }) => file)).toEqual([photo, movie, typedVideo]);
    expect(groups.slice(0, 2).every(({ error }) => error)).toBe(true);
    expect(groups[2].video).toBe(true);
  });

  it.each(["two", "One"])("keeps folder one separate from %s", (other) => {
    const a = file("a.jpg"),
      b = file("a.mov");
    Object.defineProperty(a, "webkitRelativePath", { value: "one/a.jpg" });
    Object.defineProperty(b, "webkitRelativePath", { value: `${other}/a.mov` });
    expect(groupPhotoUploads([a, b])).toEqual([{ file: a }, { file: b, video: true }]);
  });
});
