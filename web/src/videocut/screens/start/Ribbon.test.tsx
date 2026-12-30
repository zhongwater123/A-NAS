import { render, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";

import { Ribbon } from "./Ribbon";

// jsdom has no WebGL, as a browser without a graphics driver.
it("shows the still artwork where the browser cannot draw the ribbon", async () => {
  const { container } = render(<Ribbon side="left" />);
  await waitFor(() => expect(container.firstElementChild).toHaveAttribute("data-state", "still"));
  expect(container.querySelector("canvas")).toBeNull();
});
