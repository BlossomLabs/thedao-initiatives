import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import VideoPlayer from "./VideoPlayer";

const cid = "bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee";
afterEach(cleanup);
const show = () => {
  render(<VideoPlayer videos={[{ label: "720p MP4", cid }]} poster="/p.webp" label="Clip" />);
  return screen.getByLabelText<HTMLVideoElement>("Clip");
};
const mark = () => document.querySelector("[data-play-mark]");

it("with a mouse, the controls show only while it is over the video", () => {
  const video = show();
  expect(video.controls).toBe(false);
  expect(mark()).not.toBeNull();
  fireEvent.pointerEnter(video, { pointerType: "mouse" });
  expect(video.controls).toBe(true);
  expect(mark()).toBeNull();
  // Playing: nothing over the picture, the mouse on it or not.
  fireEvent.play(video);
  expect(video.controls).toBe(false);
  expect(mark()).toBeNull();
  // Paused: its controls again, while the mouse is on it.
  fireEvent.pause(video);
  expect(video.controls).toBe(true);
  fireEvent.pointerLeave(video, { pointerType: "mouse" });
  expect(video.controls).toBe(false);
  expect(mark()).not.toBeNull();
});

it("while it plays, the controls show with the mouse down where their bar is", () => {
  const video = show();
  vi.spyOn(video, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
  fireEvent.pointerEnter(video, { pointerType: "mouse" });
  fireEvent.play(video);
  fireEvent.pointerMove(video, { pointerType: "mouse", clientY: 180 });
  expect(video.controls).toBe(false);
  fireEvent.pointerMove(video, { pointerType: "mouse", clientY: 340 });
  expect(video.controls).toBe(true);
  // A drag along the bar keeps them, up over the picture too.
  fireEvent.pointerMove(video, { pointerType: "mouse", clientY: 200, buttons: 1 });
  expect(video.controls).toBe(true);
  fireEvent.pointerMove(video, { pointerType: "mouse", clientY: 200 });
  expect(video.controls).toBe(false);
  fireEvent.pointerMove(video, { pointerType: "mouse", clientY: 340 });
  fireEvent.pointerLeave(video, { pointerType: "mouse" });
  expect(video.controls).toBe(false);
});

it("a drag on the controls keeps them until it ends", () => {
  const video = show();
  fireEvent.pointerEnter(video, { pointerType: "mouse" });
  fireEvent.pointerLeave(video, { pointerType: "mouse", buttons: 1 });
  expect(video.controls).toBe(true);
  act(() => void document.dispatchEvent(new Event("pointerup")));
  expect(video.controls).toBe(false);
});

it("the keyboard reaches it, and shows its controls", () => {
  const video = show();
  vi.spyOn(video, "matches").mockReturnValue(true);
  act(() => video.focus());
  expect(video.controls).toBe(true);
  act(() => video.blur());
  expect(video.controls).toBe(false);
});

it("a tap plays it and shows the controls; a press anywhere else hides them", async () => {
  const video = show();
  expect(video.controls).toBe(false);
  fireEvent.pointerEnter(video, { pointerType: "touch" });
  fireEvent.pointerDown(video, { pointerType: "touch" });
  fireEvent.pointerUp(video, { pointerType: "touch" });
  fireEvent.pointerLeave(video, { pointerType: "touch" });
  // Not before the click: controls that come up under the finger swallow it.
  expect(video.controls).toBe(false);
  const play = vi.spyOn(video, "play").mockResolvedValue();
  fireEvent.click(video);
  expect(video.controls).toBe(true);
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  fireEvent.pointerDown(document.body, { pointerType: "touch" });
  expect(video.controls).toBe(false);
});

it("a press anywhere else hides the keyboard's controls too", () => {
  const video = show();
  vi.spyOn(video, "matches").mockReturnValue(true);
  act(() => video.focus());
  expect(video.controls).toBe(true);
  fireEvent.pointerDown(document.body, { pointerType: "mouse" });
  expect(video.controls).toBe(false);
});

it("a click anywhere starts it before it has loaded", () => {
  vi.useFakeTimers();
  try {
    const video = show();
    const play = vi.spyOn(video, "play").mockResolvedValue();
    fireEvent.click(video);
    vi.runAllTimers();
    expect(play).toHaveBeenCalledOnce();
    // Once loaded, a click is the browser's own play and pause.
    Object.defineProperty(video, "readyState", { value: 4 });
    fireEvent.click(video);
    vi.runAllTimers();
    expect(play).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("while it plays, a click or the space bar pauses it, and the arrows seek", () => {
  const video = show();
  const pause = vi.spyOn(video, "pause").mockImplementation(() => {});
  vi.spyOn(video, "paused", "get").mockReturnValue(false);
  fireEvent.play(video);
  fireEvent.click(video);
  expect(pause).toHaveBeenCalledOnce();
  expect(fireEvent.keyDown(video, { key: " " })).toBe(false);
  expect(pause).toHaveBeenCalledTimes(2);
  video.currentTime = 20;
  fireEvent.keyDown(video, { key: "ArrowRight" });
  expect(video.currentTime).toBe(25);
  fireEvent.keyDown(video, { key: "ArrowLeft" });
  expect(video.currentTime).toBe(20);
});
