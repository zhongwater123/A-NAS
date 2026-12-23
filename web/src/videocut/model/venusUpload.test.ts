import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APIError } from "../../api/client";
import { http, server } from "../../test/server";
import { getProject, giveVideo, report, resumeUpload } from "../api/client";
import { VenusFake } from "../mocks/fake";
import { videocutHandlers } from "../mocks/handlers";
import { keyOf, type LocalEntry } from "./localImport";
import { uploadDraftVisible } from "./uploadDraft";
import { type Album, createVenusUpload, UploadStopped, type VenusUpload } from "./venusUpload";

const modified = Date.parse("2026-11-20T08:00:00Z");
const video = (name: string) => new File([new Uint8Array(10)], name, { lastModified: modified });
// The day of a file is the digit in its name: a1.mov was shot on the 1st.
const listed = (name: string) => ({
  name,
  size: 10,
  modifiedAt: "2026-11-20T08:00:00Z",
  read: true,
  duration: 8,
  width: 1920,
  height: 1080,
  takenAt: `2026-11-0${/\d/.exec(name)?.[0] ?? "1"}T20:00:00+08:00`,
});

// allGiven says whether every selected file of the project has its video:
// the fake moves the project on when it is read next.
const allGiven = (fake: VenusFake, id: string) =>
  fake.project(id).files.every((file) => !file.selected || file.upload === "done");

// album stands in for the photo library: it has the files named in had,
// holds uploads while held, and fails the next upload with failing.
function fakeAlbum(had: string[] = []) {
  const waiting: (() => void)[] = [];
  const album = {
    uploaded: [] as string[],
    tries: 0,
    held: false,
    failing: undefined as Error | undefined,
    async known(files: File[]) {
      return files.map((file) => (had.includes(file.name) ? `asset:had:${file.name}` : undefined));
    },
    batches: [] as string[][],
    upload(files: File[]) {
      album.batches.push(files.map((file) => file.name));
      return files.map(async (file) => {
        album.tries += 1;
        if (album.held) await new Promise<void>((go) => waiting.push(go));
        const failing = album.failing;
        album.failing = undefined;
        if (failing) throw failing;
        album.uploaded.push(file.name);
        return `asset:${file.name}`;
      });
    },
    letGo() {
      album.held = false;
      for (const go of waiting.splice(0)) go();
    },
    canceled: [] as string[],
    pause: vi.fn(),
    resume: vi.fn(),
    detach: vi.fn(),
    cancel(files: File[]) {
      album.canceled.push(...files.map((file) => file.name));
    },
  } satisfies Album & Record<string, unknown>;
  return album;
}

let fake: VenusFake;
let uploads: VenusUpload[];
beforeEach(() => {
  fake = new VenusFake({ advanceOnRead: false, uploadsArrive: false });
  server.use(...videocutHandlers(fake, http));
  uploads = [];
});
afterEach(() => {
  for (const upload of uploads) upload.clear();
});

// uploading is a project of names asked to generate, with this tab's
// entries for the files in here; shot gives a file another takenAt.
function uploading(names: string[], here = names, shot: Record<string, string | undefined> = {}) {
  const project = fake.create(
    "k",
    names.map((name) => (name in shot ? { ...listed(name), takenAt: shot[name] } : listed(name))),
  ).project;
  fake.generate(project.id, "g");
  const entries: LocalEntry[] = here.map((name) => ({
    key: keyOf({ name, size: 10 }, modified),
    file: video(name),
    state: "read",
    projectId: project.id,
  }));
  return { project: fake.project(project.id), entries };
}

const api = () => ({
  give: vi.fn(giveVideo),
  report: vi.fn(report),
  get: vi.fn(getProject),
  resume: vi.fn(resumeUpload),
});

function venus(entries: LocalEntry[], calls = api(), every = 30_000, again = 20) {
  const upload = createVenusUpload({ api: calls, entries: () => entries, every, again });
  uploads.push(upload);
  return upload;
}

function blockedResponse() {
  let release!: () => void;
  const promise = new Promise<undefined>((resolve) => {
    release = () => resolve(undefined);
  });
  return { promise, release };
}

describe("the desktop's Venus upload", () => {
  it("excludes referenced NAS originals from matching, uploads and missing-file counts in mixed works", async () => {
    const { project } = fake.create("mixed", [{ ...listed("nas1.mov"), nasAssetId: "ref:1" }, listed("local2.mov")]);
    fake.generate(project.id, "g");
    const album = fakeAlbum();
    const known = vi.spyOn(album, "known");
    const file = video("local2.mov");
    const local: LocalEntry = { key: keyOf(file, modified), file, state: "read", projectId: project.id };
    const upload = venus([local]);
    upload.setAlbum(album);
    upload.start(fake.project(project.id));
    expect(upload.getSnapshot()[project.id]).toMatchObject({ files: 1, missing: 0 });
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(known).toHaveBeenCalledWith([file]);
    expect(album.uploaded).toEqual(["local2.mov"]);
  });

  it("leaves one transfer without deleting resumable data or giving a late result", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const calls = api();
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, calls);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    await upload.leave(project.id);
    expect(calls.report).toHaveBeenCalledWith(project.id, project.uploadAttempt, true);
    expect(album.detach).toHaveBeenCalledWith([entries[0].file], project.id);
    expect(album.canceled).toEqual([]);
    expect(upload.getSnapshot()[project.id]).toBeUndefined();
    album.letGo();
    await vi.waitFor(() => expect(album.uploaded).toHaveLength(1));
    expect(calls.give).not.toHaveBeenCalled();
  });

  it("reports confirmed bytes and waits to resume a stalled attempt until the count increases", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const firstAttempt = project.uploadAttempt ?? 0;
    let sent = 4;
    const album = Object.assign(fakeAlbum(), { watchSent: () => ({ total: () => sent, stop: vi.fn() }) });
    album.held = true;
    const calls = api();
    const upload = venus(entries, calls, 20);
    calls.resume.mockImplementation((id, key, attempt, selection, bytes) => {
      if (bytes === 4) return Promise.reject(new APIError(409, "upload_stalled"));
      return resumeUpload(id, key, attempt, selection, bytes);
    });
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(calls.report).toHaveBeenCalledWith(project.id, project.uploadAttempt, false, 4));
    await vi.waitFor(() => expect(album.tries).toBe(1));
    fake.interrupt(project.id);
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]?.stalled).toBe(true));
    expect(fake.project(project.id).state).toBe("upload_interrupted");
    expect(album.pause).not.toHaveBeenCalled();
    sent = 6;
    await vi.waitFor(() => expect(calls.report).toHaveBeenCalledWith(project.id, firstAttempt + 1, false, 6));
    expect(upload.getSnapshot()[project.id]?.stalled).toBe(false);
  });

  it("gives the videos the library has at once and uploads the rest, shot first first", async () => {
    const { project, entries } = uploading(["c3.mov", "a1.mov", "b2.mov"]);
    const album = fakeAlbum(["b2.mov"]);
    const upload = venus(entries);
    upload.setAlbum(album);
    upload.start(project);
    expect(upload.getSnapshot()[project.id]).toMatchObject({ files: 3, given: 0, missing: 0 });
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(album.uploaded).toEqual(["a1.mov", "c3.mov"]);
    // The files the library had not, as one batch: the desktop says once that they were uploaded.
    expect(album.batches).toEqual([["a1.mov", "c3.mov"]]);
    const files = fake.project(project.id).files;
    expect(files.find((file) => file.name === "b2.mov")?.assetId).toBe("asset:had:b2.mov");
    // Done: nothing left for this tab.
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]).toBeUndefined());
  });

  it("waits for the photo library, and counts files this tab does not have", async () => {
    const { project, entries } = uploading(["a1.mov", "b2.mov"], ["a1.mov"]);
    const calls = api();
    const upload = venus(entries, calls);
    upload.start(project);
    expect(upload.getSnapshot()[project.id]).toMatchObject({ files: 1, given: 0, missing: 1 });
    expect(calls.give).not.toHaveBeenCalled();
    upload.setAlbum(fakeAlbum());
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]?.given ?? 1).toBe(1));
    expect(fake.project(project.id).state).toBe("uploading");
  });

  it("reports while files are left, and resumes a project interrupted meanwhile (不用重新选择文件)", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const calls = api();
    const upload = venus(entries, calls, 20);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(calls.report).toHaveBeenCalled());
    // Two minutes without a 报到 elsewhere: the server interrupted it.
    fake.interrupt(project.id);
    await vi.waitFor(() => expect(fake.project(project.id).state).toBe("uploading"));
    expect(calls.resume).toHaveBeenCalled();
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
  });

  it("asks to continue after sleep has spanned the upload lease", async () => {
    const { project, entries } = uploading(["wakeup.mov"]);
    const calls = api();
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, calls, 35);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    const now = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 125_000);
    try {
      await vi.waitFor(() => expect(fake.project(project.id).state).toBe("upload_interrupted"));
      expect(upload.getSnapshot()[project.id]).toBeUndefined();
      expect(calls.resume).not.toHaveBeenCalled();
      expect(album.canceled).toEqual([]);
    } finally {
      clock.mockRestore();
      album.letGo();
    }
  });

  it("interrupts on pagehide with the active attempt and leaves a hidden tab running", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const first = project.uploadAttempt;
    expect(first).toBeGreaterThan(0);
    const calls = api();
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, calls);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(calls.report).not.toHaveBeenCalledWith(project.id, first, true);
    expect(album.pause).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pagehide"));
    expect(calls.report).toHaveBeenCalledWith(project.id, first, true);
    expect(album.pause).toHaveBeenCalledWith([entries[0].file], project.id);
    expect(album.canceled).toEqual([]);
    await vi.waitFor(() => expect(fake.project(project.id).state).toBe("upload_interrupted"));
    const draft = fake.project(project.id);
    // Refresh keeps the receipt; a new tab cannot display this interrupted
    // upload. Older drafts and later edits are independent of that marker.
    expect(uploadDraftVisible(draft)).toBe(true);
    const get = Storage.prototype.getItem;
    const session = vi.spyOn(Storage.prototype, "getItem");
    session.mockImplementation(function (this: Storage, key) {
      return this === sessionStorage ? null : get.call(this, key);
    });
    expect(uploadDraftVisible(draft)).toBe(false);
    expect(uploadDraftVisible({ ...draft, id: "legacy" })).toBe(true);
    expect(uploadDraftVisible({ ...draft, updatedAt: "2027-01-01" })).toBe(true);
    expect(uploadDraftVisible({ ...draft, state: "generating" })).toBe(true);
    session.mockRestore();
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(fake.project(project.id).uploadAttempt).toBeGreaterThan(first!));
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(album.tries).toBe(1);
  });

  it("leaves the tus batch paused after reconnect until the NAS's slot is free", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const calls = api();
    const upload = venus(entries, calls, 25);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    fake.interrupt(project.id);
    const other = fake.create("other", [listed("b2.mov")]).project;
    fake.generate(other.id, "other-start");
    album.resume.mockClear();
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(album.pause).toHaveBeenCalled());
    expect(calls.resume).not.toHaveBeenCalled();
    expect(album.resume).not.toHaveBeenCalled();
    fake.interrupt(other.id);
    await vi.waitFor(() => expect(album.resume).toHaveBeenCalledWith([entries[0].file], project.id));
    expect(fake.project(project.id).state).toBe("uploading");
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
  });

  it("stops for a project deleted meanwhile", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const calls = api();
    const upload = venus(entries, calls);
    fake.remove(project.id);
    upload.setAlbum(fakeAlbum());
    upload.start(project);
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]).toBeUndefined());
    expect(calls.give).not.toHaveBeenCalled();
  });

  it("releases a local job when another tab completes the project's upload", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const calls = { ...api(), get: vi.fn(getProject) };
    const upload = venus(entries, calls, 20);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));

    calls.get.mockResolvedValue({ ...project, state: "generating" });
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]).toBeUndefined());

    expect(album.detach).toHaveBeenCalledWith([entries[0].file], project.id);
    expect(upload.left(project.id)).toEqual([]);
    album.letGo();
    expect(calls.give).not.toHaveBeenCalled();
  });

  it("cancels the uploads still on their way for a project found gone", async () => {
    const { project, entries } = uploading(["a1.mov", "b2.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, api(), 20);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(2));
    // Deleted in another tab: the next 报到 finds it gone.
    fake.remove(project.id);
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]).toBeUndefined());
    expect(album.detach).not.toHaveBeenCalled();
    expect(album.canceled).toEqual(entries.map((entry) => entry.file.name));
  });

  it("holds automatic reconnect while manual reselection waits to submit", async () => {
    const { project, entries } = uploading(["a1.mov", "b2.mov"]);
    const firstAttempt = project.uploadAttempt ?? 0;
    const calls = api();
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, calls, 20);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(2));
    fake.interrupt(project.id);

    const reading = blockedResponse();
    const admitting = upload.withManualResume(project.id, async () => {
      await reading.promise;
      return resumeUpload(project.id, "manual", undefined, {
        uploadAttempt: firstAttempt,
        availableFileIds: [project.files[0].id],
        missingFileIds: [project.files[1].id],
      });
    });
    window.dispatchEvent(new Event("online"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.resume).not.toHaveBeenCalled();
    expect(fake.project(project.id).state).toBe("upload_interrupted");

    reading.release();
    const resumed = await admitting;
    upload.start(resumed);
    expect(resumed.uploadAttempt).toBe(firstAttempt + 1);
    expect(resumed.files[1]).toMatchObject({ missingOnResume: true, selected: false });
    expect(calls.resume).not.toHaveBeenCalled();
  });

  it("rechecks the same job immediately after manual reselection fails and the previous check settles", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const firstAttempt = project.uploadAttempt ?? 0;
    const calls = api();
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, calls);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));

    const ongoing = blockedResponse();
    const beforeInterrupt = { ...project };
    calls.get.mockImplementationOnce(async () => {
      await ongoing.promise;
      return beforeInterrupt;
    });
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(calls.get).toHaveBeenCalledTimes(2));
    fake.interrupt(project.id);

    const reading = blockedResponse();
    const admitting = upload.withManualResume(project.id, async () => {
      await reading.promise;
      throw new APIError(422, "nothing_selected");
    });
    window.dispatchEvent(new Event("online"));
    reading.release();
    await expect(admitting).rejects.toMatchObject({ code: "nothing_selected" });
    expect(calls.resume).not.toHaveBeenCalled();

    ongoing.release();
    await vi.waitFor(() => expect(fake.project(project.id).uploadAttempt).toBe(firstAttempt + 1));
    expect(calls.get).toHaveBeenCalledTimes(3);
    expect(calls.resume).toHaveBeenCalledTimes(1);
  });

  it("invalidates a queued recheck when the next manual resume succeeds before its answer is applied", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const firstAttempt = project.uploadAttempt;
    const calls = api();
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, calls);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));

    const ongoing = blockedResponse();
    const beforeInterrupt = { ...project };
    calls.get.mockImplementationOnce(async () => {
      await ongoing.promise;
      return beforeInterrupt;
    });
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(calls.get).toHaveBeenCalledTimes(2));
    fake.interrupt(project.id);

    await expect(
      upload.withManualResume(project.id, async () => {
        throw new APIError(422, "nothing_selected");
      }),
    ).rejects.toMatchObject({ code: "nothing_selected" });
    const resumed = await upload.withManualResume(project.id, () => resumeUpload(project.id, "manual"));
    expect(resumed.uploadAttempt).toBe((firstAttempt ?? 0) + 1);

    // Let the older check settle before the successful handler applies its
    // answer, and observe the queue through the next event loop turn.
    calls.report.mockRejectedValueOnce(new APIError(409, "upload_inactive"));
    ongoing.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.report).toHaveBeenCalledTimes(2);
    expect(calls.get).toHaveBeenCalledTimes(2);
    expect(calls.resume).not.toHaveBeenCalled();

    upload.start(resumed);
    await vi.waitFor(() => expect(calls.report).toHaveBeenCalledWith(project.id, resumed.uploadAttempt));
  });

  it("retains the tus batch when a manual resume supersedes the current attempt", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const calls = api();
    const oldAnswer = { ...project };
    // The member's 继续上传 resumed it just before this tab's own check did.
    calls.resume.mockImplementationOnce(async (id: string) => {
      upload.start(await resumeUpload(id));
      upload.start(oldAnswer); // The earlier response cannot retire the current job.
      throw new APIError(409, "project_state");
    });
    const upload = venus(entries, calls, 20);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    fake.interrupt(project.id);
    await vi.waitFor(() => expect(calls.resume).toHaveBeenCalled());
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(album.canceled).toEqual([]);
  });

  it("stop cancels the uploads of a project deleted here", async () => {
    const { project, entries } = uploading(["a1.mov", "b2.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(2));
    upload.stop(project.id);
    expect(upload.getSnapshot()[project.id]).toBeUndefined();
    expect(album.canceled).toEqual(["a1.mov", "b2.mov"]);
    // A file given meanwhile would have nothing to go to: none is.
    album.letGo();
    await new Promise((wait) => setTimeout(wait, 50));
    expect(fake.project(project.id).files.every((file) => file.upload !== "done")).toBe(true);
  });

  it("orders by when files were shot, whatever their offsets, those without a time last", async () => {
    // a was shot at 12:00 UTC, c at 13:00 UTC; b has no time.
    const { project, entries } = uploading(["c.mov", "b.mov", "a.mov"], undefined, {
      "a.mov": "2026-11-01T20:00:00+08:00",
      "b.mov": undefined,
      "c.mov": "2026-11-01T13:00:00Z",
    });
    const album = fakeAlbum();
    const upload = venus(entries);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(album.uploaded).toEqual(["a.mov", "c.mov", "b.mov"]);
  });

  it("tries a network failure again", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.failing = new TypeError("Failed to fetch");
    const upload = venus(entries);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(album.tries).toBe(2);
  });

  it("stops on a failure trying again would not mend, reports no more, and starts again when asked", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.failing = new UploadStopped("canceled");
    const calls = api();
    const upload = venus(entries, calls, 20);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() =>
      expect(upload.getSnapshot()[project.id]).toMatchObject({
        stopped: true,
        failure: { reason: "canceled" },
        given: 0,
      }),
    );
    const reports = calls.report.mock.calls.length;
    await new Promise((wait) => setTimeout(wait, 100));
    // No new upload queued and no further report after the stop notice.
    expect(album.tries).toBe(1);
    expect(calls.report.mock.calls.length).toBe(reports);
    // resume starts it again with the files this tab has.
    await vi.waitFor(() => expect(fake.project(project.id).state).toBe("upload_interrupted"));
    upload.start(await resumeUpload(project.id));
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
  });

  it("does nothing more for a project found gone when the network is back", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.failing = new TypeError("Failed to fetch");
    const calls = api();
    // The next try is far off: only the network coming back would go on.
    const upload = venus(entries, calls, 30_000, 60_000);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]?.failure?.message).toBe("Failed to fetch"));
    fake.remove(project.id);
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]).toBeUndefined());
    await new Promise((wait) => setTimeout(wait, 50));
    expect(album.tries).toBe(1);
  });

  it("goes on after the session ended and the member signed in again", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const calls = api();
    let signedOut = true;
    calls.report.mockImplementation(async (id: string) => {
      if (signedOut) throw new APIError(401, "authentication_required");
      return report(id);
    });
    const upload = venus(entries, calls, 20);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]?.failure?.message).toBe("authentication_required"));
    expect(upload.getSnapshot()[project.id]?.stopped).toBeUndefined();
    // Signed in again: the transfer queue finishes the file, and it is given.
    signedOut = false;
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
  });

  it("queues again only the file whose upload failed, not those that made their video", async () => {
    const { project, entries } = uploading(["a1.mov", "b2.mov"]);
    const album = fakeAlbum();
    album.failing = new TypeError("Failed to fetch");
    const upload = venus(entries);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(album.batches).toEqual([["a1.mov", "b2.mov"], ["a1.mov"]]);
    expect(album.uploaded).toEqual(["b2.mov", "a1.mov"]);
  });

  it("takes a file given a video elsewhere as given, and goes on with the others", async () => {
    const { project, entries } = uploading(["a1.mov", "b2.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries);
    upload.setAlbum(album);
    upload.start(project);
    // Both queued at once, as one batch of the transfer queue.
    await vi.waitFor(() => expect(album.tries).toBe(2));
    expect(album.batches).toEqual([["a1.mov", "b2.mov"]]);
    // Meanwhile another tab gave a1 a video of its own.
    fake.addVideo(project.id, "other-tab", "asset:other", project.files[0].id);
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(fake.project(project.id).files[0].assetId).toBe("asset:other");
    expect(album.uploaded).toEqual(["a1.mov", "b2.mov"]);
  });

  it("stops on the photo library's not found, which says nothing of the project", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.failing = new APIError(404, "not_found", "upload gone");
    const upload = venus(entries);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() =>
      expect(upload.getSnapshot()[project.id]).toMatchObject({
        stopped: true,
        failure: { reason: "failed", message: "upload gone" },
      }),
    );
  });

  it("started again after it stopped, waits for the upload under way instead of queuing it again", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const calls = api();
    calls.report.mockImplementationOnce(report).mockRejectedValueOnce(new APIError(422, "validation_failed"));
    const upload = venus(entries, calls, 20);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(upload.getSnapshot()[project.id]?.stopped).toBe(true));
    await vi.waitFor(() => expect(fake.project(project.id).state).toBe("upload_interrupted"));
    upload.start(await resumeUpload(project.id));
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
    expect(album.tries).toBe(1);
  });

  it("requires a numbered heartbeat before a confirmed admission can start tus", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    const calls = api();
    const confirmation = blockedResponse();
    calls.report.mockReturnValueOnce(confirmation.promise);
    const upload = venus(entries, calls);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(calls.report).toHaveBeenCalledWith(project.id, project.uploadAttempt));
    expect(album.tries).toBe(0);
    const date = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 71_000);
    try {
      confirmation.release();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(album.tries).toBe(0);
    } finally {
      date.mockRestore();
    }
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(album.tries).toBe(1));
  });

  it("freshly confirms a preserved page and waits for an already sent leave on a returning page", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const calls = api();
    const upload = venus(entries, calls);
    const first = project.uploadAttempt;
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    expect(calls.report).not.toHaveBeenCalledWith(project.id, first, true);
    const confirm = blockedResponse();
    calls.report.mockReturnValueOnce(confirm.promise);
    album.resume.mockClear();
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(calls.report).toHaveBeenCalledTimes(2));
    expect(album.resume).not.toHaveBeenCalled();
    confirm.release();
    await vi.waitFor(() => expect(album.resume).toHaveBeenCalledTimes(1));

    const leave = blockedResponse();
    calls.report.mockImplementationOnce(async (id, attempt, leaving) => {
      await leave.promise;
      return report(id, attempt, leaving);
    });
    album.resume.mockClear();
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("pageshow"));
    expect(calls.get).toHaveBeenCalledTimes(2);
    expect(album.resume).not.toHaveBeenCalled();
    leave.release();
    await vi.waitFor(() => expect(album.resume).toHaveBeenCalledTimes(1));
    expect(fake.project(project.id).uploadAttempt).toBeGreaterThan(first!);
  });

  it("reuses the same resume identity after the NAS resumed but its response was lost", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const first = project.uploadAttempt!;
    const album = fakeAlbum();
    album.held = true;
    const calls = api();
    calls.resume.mockImplementationOnce(async (id, key, attempt) => {
      await resumeUpload(id, key, attempt);
      throw new TypeError("Failed to fetch");
    });
    const upload = venus(entries, calls, 25);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    fake.interrupt(project.id);
    await vi.waitFor(() => expect(calls.resume).toHaveBeenCalledTimes(2));
    expect(calls.resume.mock.calls[0]).toEqual(calls.resume.mock.calls[1]);
    expect(calls.resume.mock.calls[0][1]).toBeTruthy();
    expect(fake.project(project.id).uploadAttempt).toBe(first + 1);
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, project.id)).toBe(true));
  });

  it("queues the same File separately for different works and detaches when a different tab finishes one", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const other = fake.create("other", [listed("a1.mov")]).project;
    const album = fakeAlbum();
    album.held = true;
    const upload = venus([...entries, { ...entries[0], projectId: other.id }], api(), 25);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    fake.interrupt(project.id);
    upload.start(fake.generate(other.id, "g-other"));
    await vi.waitFor(() => expect(album.tries).toBe(2));
    fake.addVideo(other.id, "other-finished", "photo:other", other.files[0].id);
    fake.step(other.id);
    await vi.waitFor(() => expect(album.detach).toHaveBeenCalledWith([entries[0].file], other.id));
    expect(upload.getSnapshot()[other.id]).toBeUndefined();
    expect(album.canceled).toEqual([]);
  });

  it("does not make a first keyed request against a later interruption", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const originalAttempt = project.uploadAttempt;
    const calls = api();
    const blocked = blockedResponse();
    calls.resume.mockImplementationOnce(async (...args) => {
      await blocked.promise;
      return resumeUpload(...args);
    });
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, calls, 25);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    fake.interrupt(project.id);
    await vi.waitFor(() => expect(calls.resume).toHaveBeenCalledWith(project.id, expect.any(String), originalAttempt));
    const otherAttempt = fake.resume(project.id, "other-tab").uploadAttempt;
    fake.interrupt(project.id);
    blocked.release();
    await vi.waitFor(() => expect(album.detach).toHaveBeenCalledTimes(1));
    expect(fake.project(project.id)).toMatchObject({ state: "upload_interrupted", uploadAttempt: otherAttempt });
    expect(album.canceled).toEqual([]);
  });

  it("cancels a deleted project's transfer without canceling the same file in another work", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const other = fake.create("other", [listed("a1.mov")]).project;
    const calls = api();
    const album = fakeAlbum();
    album.held = true;
    const cancel = vi.spyOn(album, "cancel");
    const upload = venus([...entries, { ...entries[0], projectId: other.id }], calls, 25);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    fake.interrupt(project.id);
    upload.start(fake.generate(other.id, "g-other"));
    await vi.waitFor(() => expect(album.tries).toBe(2));
    calls.get.mockImplementation((id) =>
      id === project.id ? Promise.reject(new APIError(404, "not_found")) : getProject(id),
    );
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith([entries[0].file], project.id));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(album.detach).not.toHaveBeenCalled();
    expect(upload.getSnapshot()[other.id]).toBeDefined();
    album.letGo();
    await vi.waitFor(() => expect(allGiven(fake, other.id)).toBe(true));
  });

  it("does not pick up the attempt another tab owns after retiring a superseded job", async () => {
    const { project, entries } = uploading(["a1.mov"]);
    const album = fakeAlbum();
    album.held = true;
    const upload = venus(entries, api(), 25);
    upload.setAlbum(album);
    upload.start(project);
    await vi.waitFor(() => expect(album.tries).toBe(1));
    fake.interrupt(project.id);
    fake.resume(project.id, "other-tab");
    await vi.waitFor(() => expect(album.detach).toHaveBeenCalledTimes(1));
    expect(upload.getSnapshot()[project.id]).toBeUndefined();
    expect(album.tries).toBe(1);
  });
});
