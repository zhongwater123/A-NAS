import { expect, it } from "vitest";

import { container } from "../test/handlers/docker";
import type { ContainerImage } from "./api";
import { imageUsers, projectImageUsers } from "./model";

it("indexes image users with the original precedence, ambiguity and order", () => {
  const image = (id: string, tags: string[]): ContainerImage => ({ id, tags, sizeBytes: 0, createdAt: "" });
  const images = [
    image("sha256:a", ["nginx", "docker.io/library/nginx:latest", "sha256:a"]),
    image("sha256:b", ["index.docker.io/library/nginx"]),
    image("sha256:c", []),
  ];
  const items = [
    container("legacy", { imageId: "", image: "nginx@sha256:abc" }),
    container("direct", { imageId: "sha256:c", image: "nginx" }),
    container("both", { imageId: "", image: "sha256:a" }),
    container("missing", { imageId: "unknown", image: "nginx" }),
    container("alias", { imageId: "", image: "docker.io/library/nginx:latest" }),
  ];
  const projected = projectImageUsers(images, items);
  for (const row of images) expect(projected.get(row)).toEqual(imageUsers(row, items));
  expect(projected.get(images[0])?.map((item) => item.name)).toEqual(["legacy", "both", "alias"]);
  expect(projected.get(images[1])?.map((item) => item.name)).toEqual(["legacy", "alias"]);
  expect(projected.get(images[2])?.map((item) => item.name)).toEqual(["direct"]);
});
