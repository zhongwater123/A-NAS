import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { mediaHandlers, mediaHome, mediaLibrary } from "../test/handlers/media";
import { apiError, http, server } from "../test/server";
import type { Title } from "./api";
import { MediaCenter } from "./MediaCenter";

const library = mediaLibrary();
const title = (id: string, name: string): Title => ({
  id,
  title: name,
  type: "movie",
  libraryId: library.id,
  favorite: false,
  addedAt: "2026-11-01T00:00:00Z",
  artwork: { poster: false, backdrop: false, thumb: false, version: "1" },
});
const film = title("video:one", "山间影院");
const second = title("video:two", "雨中散步");
const home = mediaHome({ libraries: 1, featured: [film], recent: [film] });

beforeEach(() => {
  setSession(session({ id: "user:admin" }));
  server.use(...mediaHandlers({ libraries: [library], home }));
});
afterEach(() => setSession());

function recordFavorites() {
  const favorites: string[] = [];
  server.use(
    http.put("/api/v1/media/favorites/{titleId}", ({ params, response }) => {
      favorites.push(params.titleId);
      return response(204).empty();
    }),
  );
  return favorites;
}

describe("MediaCenter home recovery", () => {
  it("shows a home retry after a failed read and empty only after a successful read", async () => {
    let homes = 0;
    let libraries = 0;
    server.use(
      http.get("/api/v1/media/home", ({ response }) =>
        ++homes === 1
          ? response(503).json(apiError("media_unavailable"))
          : response(200).json(mediaHome({ libraries: 1 })),
      ),
      http.get("/api/v1/media/libraries", ({ response }) => {
        libraries += 1;
        return response(200).json({ items: [library], processing: true });
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    expect(await screen.findByRole("alert")).toHaveTextContent("影视首页读取失败");
    expect(screen.queryByRole("heading", { name: "媒体库里还没有视频" })).toBeNull();
    expect(homes).toBe(1);
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("heading", { name: "媒体库里还没有视频" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect({ homes, libraries }).toEqual({ homes: 2, libraries: 1 });
  });

  it("keeps a parallel home result when retrying only the failed library read", async () => {
    let homes = 0;
    let libraries = 0;
    server.use(
      http.get("/api/v1/media/home", ({ response }) => {
        homes += 1;
        return response(200).json(home);
      }),
      http.get("/api/v1/media/libraries", ({ response }) =>
        ++libraries === 1
          ? response(503).json(apiError("media_unavailable"))
          : response(200).json({ items: [library], processing: true }),
      ),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    expect(await screen.findByRole("heading", { name: "影视中心暂时不可用" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("heading", { name: film.title })).toBeTruthy();
    expect({ homes, libraries }).toEqual({ homes: 1, libraries: 2 });
  });

  it("keeps the home shelves when a successful favorite is followed by a failed read", async () => {
    const favorites = recordFavorites();
    let homes = 0;
    server.use(
      http.get("/api/v1/media/home", ({ response }) => {
        homes += 1;
        if (homes === 2) return HttpResponse.error();
        return response(200).json(
          homes === 1 ? home : mediaHome({ libraries: 1, featured: [second], recent: [second] }),
        );
      }),
    );
    const user = userEvent.setup();
    render(<MediaCenter userId="user:admin" isAdmin />);
    const row = await screen.findByRole("region", { name: "最近添加" });
    await user.click(within(row).getByRole("button", { name: "收藏" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("以下是上次的内容");
    expect(
      within(screen.getByRole("region", { name: "精选" })).getByRole("heading", { name: film.title }),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("heading", { name: second.title })).toBeTruthy();
    expect(favorites).toEqual([film.id]);
    expect(homes).toBe(3);
  });
});
