import { useState } from "react";

import { appWindowShown } from "./useWindowShown";

// useReturnFocus is what a dialog opened over the window calls as it closes,
// with Radix as its onCloseAutoFocus: the focus goes back to what had it when
// the dialog opened, such as the photo viewer's 加入相册, so that the viewer's
// keys work again. Radix returns it only to a Dialog.Trigger, and these
// dialogs open from many places. A focus that has gone elsewhere meanwhile
// stays there; one on the page or on the window itself, where pressing the
// dialog's backdrop leaves it, comes back.
export function useReturnFocus() {
  const [opener] = useState(() => document.activeElement);
  return (event?: Event) => {
    event?.preventDefault();
    if (
      opener instanceof HTMLElement &&
      opener.isConnected &&
      appWindowShown(opener) &&
      document.activeElement?.contains(opener)
    )
      opener.focus({ preventScroll: true });
  };
}
