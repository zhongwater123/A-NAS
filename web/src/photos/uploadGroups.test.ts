import { expect, it } from "vitest";

import { groupPhotoUploads } from "./uploadGroups";

// A file is written as its path in the folder chosen, if any, with its type.
const file = (path: string, type = "") =>
  Object.defineProperty(new File(["data"], path.split("/").at(-1)!, { type }), "webkitRelativePath", {
    value: path.includes("/") ? path : "",
  });

it.each([
  { files: ["img_1.MOV", "IMG_1.HEIC"], groups: ["IMG_1.HEIC + img_1.MOV"] },
  { files: ["android.jpg", "still.png"], groups: ["android.jpg", "still.png"] },
  // A MOV on its own may complete a still uploaded earlier.
  { files: ["a.mov", "b.jpg"], groups: ["b.jpg", "a.mov (video)"] },
  { files: ["a.MP4", "a.JPG"], groups: ["a.JPG", "a.MP4 (video)"] },
  { files: ["a.mov", "a.png"], groups: ["a.png", "a.mov (video)"] },
  { files: ["one/a.jpg", "One/a.mov"], groups: ["a.jpg", "a.mov (video)"] },
  { files: ["one/a.jpg", "one/a.mov"], groups: ["a.jpg + a.mov"] },
  { files: ["a.jpg", "a.heic", "a.mov"], groups: ["a.jpg (ambiguous)", "a.heic (ambiguous)", "a.mov (ambiguous)"] },
  {
    files: ["other.mp4", "B.mov", "a.heic", "b.jpg", "A.MOV", "ordinary.png", "b.MOV"],
    groups: [
      "a.heic + A.MOV",
      "b.jpg (ambiguous)",
      "ordinary.png",
      "other.mp4 (video)",
      "B.mov (ambiguous)",
      "b.MOV (ambiguous)",
    ],
  },
])("pairs a still with the one MOV of its name and folder: $files", ({ files, groups }) => {
  const read = groupPhotoUploads(files.map((path) => file(path)));
  expect(
    read.map(({ file: { name }, motion, video, error }) =>
      motion ? `${name} + ${motion.name}` : `${name}${error ? " (ambiguous)" : video ? " (video)" : ""}`,
    ),
  ).toEqual(groups);
});

it("tells a video by its type too", () => {
  const clip = file("clip", "video/webm");
  expect(groupPhotoUploads([clip])).toEqual([{ file: clip, video: true }]);
});
