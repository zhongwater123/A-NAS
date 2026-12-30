import { expect, it } from "vitest";

import { batchByDay, maxPhotos } from "./fromLibrary";

const day = (date: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `${date} ${i}`, day: date }));

it.each([
  { name: "a day whole", photos: [...day("05-02", 150), ...day("05-01", 30), ...day("05-03", 60)], sizes: [180, 60] },
  { name: "parts of a day larger than one request", photos: day("05-01", maxPhotos + 1), sizes: [maxPhotos, 1] },
])("puts $name into each request, the days in order", ({ photos, sizes }) => {
  const batches = batchByDay(photos);
  expect(batches.map((batch) => batch.length)).toEqual(sizes);
  // The sort is stable: within a day the order chosen stays.
  expect(batches.flat()).toEqual([...photos].sort((a, b) => a.day.localeCompare(b.day)).map(({ id }) => id));
});
